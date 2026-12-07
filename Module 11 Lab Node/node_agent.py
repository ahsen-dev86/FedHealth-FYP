"""FedHealth lab node agent (Module 11).

Runs inside the lab's own Docker container, next to the lab's data. It:
  * checks in with FedHealth every 30 s (heartbeat) using the lab's node key,
  * checks the lab's CSV and Excel files with the same rules training applies,
  * reports COUNTS ONLY: rows, rows accepted, flag reasons, label counts, and
  * takes part in federated training when an administrator starts a run that
    includes this lab (fl_client.py): it trains on the lab's rows and sends only
    the model update, encrypted with Paillier when the run uses it.
Patient rows never leave this container.

Configuration (environment, normally the node's .env):
  FEDHEALTH_URL        FedHealth API address, e.g. https://fedhealth.example.org/api
  FEDHEALTH_NODE_KEY   the key created on the Lab Node page (fhn_...)
  DATA_DIR             folder with the lab's CSV / Excel files or PDF CBC reports (default /data, mounted read-only)
  FEDHEALTH_CA_CERT   CA certificate to trust for FedHealth's HTTPS (optional;
                       needed for the self-signed certificate of a test server)
  FEDHEALTH_PAILLIER_KEY  the federation's Paillier private key (Module 5
                       private.json), default /keys/private.json; only for
                       encrypted runs. It never leaves the node.
Optional: HEARTBEAT_S, SCAN_S (defaults come from the server), LOG_LEVEL.

Data files: CSV or Excel (.xlsx) files with the ten CBC columns (WBC, RBC, HGB, HCT, MCV, MCH, MCHC,
RDW, PLT, NEUTp) in canonical units (see fedhealth_ml.schema.UNITS) and a
`label` column (healthy, anemia, thalassemia, leukemia). Optional: row_id, split.
PDF CBC reports (one patient per file): see parse_cbc_report.
"""
import csv
import json
import logging
import math
import os
import re
import signal
import ssl
import sys
import time
import urllib.error
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fedhealth_ml import schema  # noqa: E402  (the shared four-class contract)

VERSION = "fedhealth-lab-node 1.2.0"
# Touched after every heartbeat FedHealth accepted; the Docker health check reads it.
HEALTH_FILE = Path(os.environ.get("HEALTH_FILE", "/tmp/fedhealth-node-ok"))
log = logging.getLogger("lab-node")

# Why a row is not used for training, checked in this order (first failure wins).
R_LABEL = "Missing or unknown label"
R_NUMERIC = "Non-numeric value"
R_RANGE = "Value outside plausible range"
R_EMPTY = "No CBC values"
R_SPLIT = "Not marked for training (split column)"
R_DUPLICATE = "Duplicate row ID"
R_COLUMNS = "File is missing CBC or label columns"


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# --------------------------------------------------------------------- data --
def check_row(row):
    """Return the reason this row cannot be used for training, or None if it can.
    Mirrors Module 4 task.prepare_partition_records with canonical units:
    normalize_units (numeric, finite, inside PLAUSIBLE_RANGES, at least one value)
    and encode_labels (one of the four classes)."""
    if (row.get("label") or "").strip() not in schema.CLASSES:
        return R_LABEL
    present = 0
    for f in schema.FEATURES:
        raw = (row.get(f) or "").strip()
        if not raw:
            continue
        try:
            v = float(raw)
        except ValueError:
            return R_NUMERIC
        lo, hi = schema.PLAUSIBLE_RANGES[f]
        if not math.isfinite(v) or v < lo or v > hi:
            return R_RANGE
        present += 1
    if not present:
        return R_EMPTY
    split = (row.get("split") or "").strip()
    if split and split != "train":
        return R_SPLIT
    return None


DATA_SUFFIXES = (".csv", ".xlsx", ".pdf")


def data_files(data_dir):
    """The lab's data files: *.csv, *.xlsx and *.pdf (not Excel's ~$ lock files or hidden files)."""
    try:
        return sorted(p for p in Path(data_dir).iterdir()
                      if p.is_file() and p.suffix.lower() in DATA_SUFFIXES
                      and not p.name.startswith(("~$", ".")))
    except OSError:
        return []


def _cell(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v)) if abs(v) < 1e15 else str(v)
    return str(v).strip()


# ------------------------------------------------------- PDF CBC reports --
# A lab's printed CBC report (one patient per PDF, e.g. Citi Lab's "CP (Complete
# Blood Picture)"): one line per test, "<test name> <value> <unit> <reference range>".
# Only the ten CBC values and the pathologist's comment are read; names, MR
# numbers and any other identifiers on the report are ignored.
R_PDF_NO_DIAGNOSIS = "PDF report without a usable diagnosis comment"
R_PDF_NO_VALUES = "PDF report with no CBC values found"

# Test-name patterns per feature, matched at the start of a line (first match wins,
# so "MCHC" is tried before "MCH" and absolute counts never match NEUTp).
_PDF_FIELDS = [
    ("HGB", r"(?:haemoglobin|hemoglobin|hb|hgb)\b"),
    ("WBC", r"(?:wbc(?:\s+count)?\s*\(tlc\)|wbc(?:\s+count)?\b|tlc\b|total\s+leu[ck]ocyte\s+count\b)"),
    ("RBC", r"(?:total\s+rbc|rbc(?:\s+count)?|red\s+(?:blood\s+)?cell\s+count)\b"),
    ("HCT", r"(?:hct|pcv|ha?ematocrit)\b"),
    ("MCHC", r"mchc\b"),
    ("MCH", r"mch\b"),
    ("MCV", r"mcv\b"),
    ("RDW", r"rdw(?:[-\s]?cv)?\b"),
    ("PLT", r"(?:platelet\s+count|platelets|plt)\b"),
    ("NEUTp", r"(?:polymorphs|neutrophils|neutrophil\s*%|neut\s*%)"),
]
_NUMBER = r"([0-9][0-9,]*\.?[0-9]*)"
# Units the report may use instead of FedHealth's canonical ones: (feature, divisor
# applied when the value is too large to be canonical).
_RESCALE = {"WBC": (200, 1000), "PLT": (1500, 1000), "HGB": (30, 10), "RBC": (100, 1_000_000)}


def _pdf_text(path):
    from pypdf import PdfReader  # only needed for PDF reports
    return "\n".join((page.extract_text() or "") for page in PdfReader(str(path)).pages)


def pdf_comment(text):
    """The pathologist's comment block ("Comments: ..."), whitespace-collapsed."""
    m = re.search(r"comments?\s*:\s*(.*?)(?:\n\s*(?:machine\s+remarks|note\s*:|page\s+\d)|\Z)", text, re.I | re.S)
    return re.sub(r"\s+", " ", m.group(1)).strip() if m else ""


def label_from_comment(comment):
    """Map the pathologist's comment to a training label, or None when it does not
    clearly name one of the four classes. Conservative on purpose: a condition only
    "to rule out" / "to exclude" does not count, and a picture with any other
    finding (platelets, white cells, erythrocytosis) is not labelled healthy."""
    c = comment.lower().replace("anaemi", "anemi").replace("leukaemi", "leukemi").replace("haem", "hem")
    if not c:
        return None
    hedged = lambda term: re.search(rf"(?:rule\s+out|exclude|r/o|\?)[^.]*{term}", c)  # noqa: E731
    if re.search(r"leukemi|blast", c) and not hedged(r"(?:leukemi|blast)"):
        return "leukemia"
    if "thalassemi" in c and not hedged("thalassemi"):
        return "thalassemia"
    if re.search(r"\banemi", c) and not re.search(r"\bno\s+(?:evidence\s+of\s+)?anemi", c):
        return "anemia"
    findings = [s.strip(" .-") for s in re.split(r"(?:^|\s)-\s|\.\s", c) if s.strip(" .-")]
    normal = lambda s: re.fullmatch(r"(?:normocytic\s+normochromic\s+(?:blood\s+)?picture|please\s+correlate\s+clinically)", s)  # noqa: E731
    if findings and all(normal(s) for s in findings) and any("normocytic" in s for s in findings):
        return "healthy"
    return None


def parse_cbc_report(text):
    """One row (dict of strings, canonical units) from a CBC report's text."""
    row = {f: "" for f in schema.FEATURES}
    for line in text.splitlines():
        line = line.strip()
        for feature, pattern in _PDF_FIELDS:
            if row[feature]:
                continue
            m = re.match(rf"{pattern}\s*[:\-]?\s*{_NUMBER}", line, re.I)
            if not m or (feature == "NEUTp" and re.match(r"absolute", line, re.I)):
                continue
            value = float(m.group(1).replace(",", ""))
            limit, divisor = _RESCALE.get(feature, (None, None))
            if limit and value > limit:
                value /= divisor
            row[feature] = f"{value:.4g}"
            break
    comment = pdf_comment(text)
    explicit = re.search(r"(?:final\s+)?diagnosis\s*:\s*(healthy|normal|anemia|anaemia|thalassemia|thalassaemia|leukemia|leukaemia)", text, re.I)
    if explicit:
        word = explicit.group(1).lower().replace("ae", "e")
        row["label"] = "healthy" if word == "normal" else word
    else:
        row["label"] = label_from_comment(comment) or ""
    if not any(row[f] for f in schema.FEATURES):
        row["_reason"] = R_PDF_NO_VALUES
    elif not row["label"]:
        row["_reason"] = R_PDF_NO_DIAGNOSIS
    return row


def read_tables(path):
    """Yield (columns, rows) for a data file: one table for a CSV, one per
    worksheet for an Excel file (first row = header), one single-row table for
    a PDF CBC report. Rows are dicts of strings."""
    if path.suffix.lower() == ".pdf":
        yield {"label", *schema.FEATURES}, [parse_cbc_report(_pdf_text(path))]
        return
    if path.suffix.lower() == ".xlsx":
        from openpyxl import load_workbook  # only needed for Excel files
        wb = load_workbook(path, read_only=True, data_only=True)
        try:
            for ws in wb.worksheets:
                it = ws.iter_rows(values_only=True)
                header = next(it, None)
                if not header:
                    continue
                names = [_cell(h) for h in header]
                rows = [dict(zip(names, (_cell(c) for c in r))) for r in it
                        if any(c is not None and _cell(c) != "" for c in r)]
                yield set(n for n in names if n), rows
        finally:
            wb.close()
    else:
        with path.open(newline="", encoding="utf-8-sig") as fh:
            reader = csv.DictReader(fh)
            columns = set(reader.fieldnames or [])
            yield columns, list(reader)


def scan(data_dir, collect=False):
    """Check every CSV / Excel / PDF file in data_dir. Returns a summary of counts only.

    With collect=True also returns the accepted rows (feature values, None when
    empty) and their labels, for local training; these never leave the node."""
    files = data_files(data_dir)
    flagged, labels = Counter(), Counter()
    total = accepted = 0
    seen_ids = set()
    kept_rows, kept_labels = [], []
    for path in files:
        try:
            tables = list(read_tables(path))
        except Exception as e:  # unreadable CSV or a corrupt / password-protected workbook
            log.warning("cannot read %s: %s", path.name, e)
            flagged[f"Unreadable file ({path.name})"[:120]] += 1
            continue
        for columns, rows in tables:
            total += len(rows)
            if not {"label", *schema.FEATURES} <= columns:
                flagged[R_COLUMNS] += len(rows)
                log.warning("%s is missing columns: %s", path.name, sorted({"label", *schema.FEATURES} - columns))
                continue
            for row in rows:
                reason = row.get("_reason") or check_row(row)
                row_id = (row.get("row_id") or "").strip()
                if reason is None and row_id:
                    if row_id in seen_ids:
                        reason = R_DUPLICATE
                    seen_ids.add(row_id)
                if reason:
                    flagged[reason] += 1
                else:
                    accepted += 1
                    labels[row["label"].strip()] += 1
                    if collect:
                        kept_rows.append([float(row[f]) if (row.get(f) or "").strip() else None for f in schema.FEATURES])
                        kept_labels.append(row["label"].strip())
    summary = {
        "files": len(files),
        "rows_total": total,
        "rows_accepted": accepted,
        "flagged": [{"reason": r, "count": c} for r, c in flagged.most_common(20)],
        "by_label": [{"condition": c, "count": labels[c]} for c in schema.CLASSES if labels[c]],
    }
    return (summary, kept_rows, kept_labels) if collect else summary


def data_signature(data_dir):
    """Cheap change detector: names, sizes and modification times of the data files."""
    try:
        return tuple(sorted((p.name, p.stat().st_size, p.stat().st_mtime_ns)
                            for p in data_files(data_dir)))
    except OSError:
        return None


# ------------------------------------------------------------------ network --
class Unauthorized(Exception):
    pass


class Conflict(RuntimeError):
    """HTTP 409: e.g. the federated round moved on. Not a connection problem."""


class FedHealth:
    def __init__(self, url, key, timeout=15, ca_cert=None):
        self.url, self.key, self.timeout = url.rstrip("/"), key, timeout
        # HTTPS: verify FedHealth's certificate (system CAs, or the given CA file).
        self.context = ssl.create_default_context(cafile=ca_cert) if ca_cert else None

    def request(self, method, path, body=None, timeout=None):
        req = urllib.request.Request(
            f"{self.url}/node/{path}", method=method,
            data=json.dumps(body, separators=(",", ":")).encode() if body is not None else None,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.key}",
                     "User-Agent": VERSION})
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout, context=self.context) as res:
                return json.loads(res.read() or b"{}")
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            if e.code == 401:
                raise Unauthorized(detail) from None
            if e.code == 409:
                raise Conflict(detail) from None
            raise RuntimeError(f"HTTP {e.code}: {detail}") from None

    def post(self, path, body, timeout=None):
        return self.request("POST", path, body, timeout)

    def get(self, path, timeout=None):
        return self.request("GET", path, None, timeout)


# --------------------------------------------------------------------- main --
class Node:
    FL_POLL_S = 5  # while in a federated run, ask for the next task this often

    def __init__(self, api, data_dir, heartbeat_s=None, scan_s=None, paillier_key=None):
        self.api, self.data_dir = api, data_dir
        self.heartbeat_s, self.scan_s = heartbeat_s or 30, scan_s or 600
        self.fixed_heartbeat, self.fixed_scan = heartbeat_s is not None, scan_s is not None
        self.started_at = now_iso()
        self.events = []          # queued until FedHealth answers
        self.connected = None     # None = never tried, True/False afterwards
        self.last_scan_at = 0.0
        self.last_signature = object()
        self.last_summary = None
        self.stopping = False
        self.in_run = False
        self.private_key, self.encryption = None, {"scheme": "none", "key_bits": None, "key_loaded": False}
        if paillier_key:
            try:
                import fl_client
                self.private_key, self.encryption = fl_client.load_private_key(paillier_key)
                if self.private_key is not None:
                    log.info("Paillier private key loaded (%s bits, key %s)", self.encryption["key_bits"], self.encryption["key_id"])
            except Exception as e:  # noqa: BLE001  a broken key file must not stop the node
                log.error("cannot load the Paillier key %s: %s", paillier_key, e)
                self.event("error", f"Cannot load the Paillier private key: {type(e).__name__}")

    def event(self, level, message):
        log.log({"info": logging.INFO, "warn": logging.WARNING, "error": logging.ERROR}[level], message)
        self.events.append({"at": now_iso(), "level": level, "message": message[:300]})
        self.events = self.events[-50:]

    def flush_events(self):
        while self.events:
            batch = self.events[:20]
            self.api.post("events", {"events": batch})
            self.events = self.events[len(batch):]

    def heartbeat(self):
        r = self.api.post("heartbeat", {
            "client_version": VERSION,
            "started_at": self.started_at,
            "encryption": self.encryption,
        })
        self.in_run = bool(r.get("federated_run"))
        if not self.fixed_heartbeat:
            self.heartbeat_s = int(r.get("heartbeat_s") or self.heartbeat_s)
        if not self.fixed_scan:
            self.scan_s = int(r.get("summary_s") or self.scan_s)
        return r

    def maybe_scan(self):
        signature = data_signature(self.data_dir)
        due = time.monotonic() - self.last_scan_at >= self.scan_s
        if not due and signature == self.last_signature:
            return
        summary = scan(self.data_dir)
        self.last_scan_at, self.last_signature = time.monotonic(), signature
        self.api.post("summary", summary)
        if summary != self.last_summary:
            if not summary["files"]:
                self.event("warn", f"No CSV, Excel or PDF files in the data folder ({self.data_dir}); nothing to train on yet")
            else:
                flagged = summary["rows_total"] - summary["rows_accepted"]
                self.event("warn" if flagged else "info",
                           f"Data check: {summary['rows_total']:,} rows in {summary['files']} file(s), "
                           f"{summary['rows_accepted']:,} ready for training, {flagged:,} flagged")
        self.last_summary = summary

    def fl_step(self):
        """If FedHealth has a federated-training task for this lab, do it and send the update."""
        reply = self.api.get("fl/task")
        task = reply.get("task")
        if not task:
            return
        import fl_client
        summary, rows, labels = scan(self.data_dir, collect=True)
        what = fl_client.describe(task)
        try:
            body = fl_client.run_task(task, rows, labels, self.private_key)
        except fl_client.Decline as d:
            self.event("error", f"{what}: cannot take part: {d}")
            self.api.post("fl/decline", {"run_id": task["run_id"], "round": task["round"], "reason": str(d)[:200]})
            return
        except Exception as e:  # noqa: BLE001  report the failure, never the data
            log.exception("federated task failed")
            reason = f"node error during training: {type(e).__name__}"
            self.event("error", f"{what}: {reason}")
            self.api.post("fl/decline", {"run_id": task["run_id"], "round": task["round"], "reason": reason})
            return
        try:
            self.api.post("fl/update", body, timeout=300)
        except Conflict as e:
            log.warning("update not accepted: %s", e)
            return
        acc = sum(body["eval"]["confusion"][i][i] for i in range(len(body["eval"]["confusion"]))) / body["eval"]["rows"]
        if "fit" in body:
            size = len(body["fit"].get("cipher") or json.dumps(body["fit"].get("weights")))
            enc = f", encrypted in {body['fit']['encrypt_seconds']:.1f} s" if body["fit"].get("cipher") else ""
            self.event("info", f"{what}: trained on {body['fit']['train_rows']:,} rows, sent update "
                               f"({size / 1024:,.0f} KB{enc}); network received was {100 * acc:.1f}% accurate here")
        else:
            self.event("info", f"{what}: final network {100 * acc:.1f}% accurate on this lab's {body['eval']['rows']:,} rows")

    def run(self):
        self.event("info", f"Node started ({VERSION}); data folder {self.data_dir}")
        backoff = 5
        while not self.stopping:
            try:
                r = self.heartbeat()
                if self.connected is not True:
                    log.info("connected to FedHealth as lab %r", r.get("lab", {}).get("name"))
                    if self.connected is False:
                        self.event("info", "Connection to FedHealth restored")
                self.connected, backoff = True, 5
                try:
                    HEALTH_FILE.write_text(now_iso())
                except OSError:
                    pass
                self.flush_events()
                self.maybe_scan()
                if self.in_run:
                    try:
                        self.fl_step()
                    except Conflict as e:
                        log.info("federated round moved on: %s", e)
                self.flush_events()
                self.sleep(self.FL_POLL_S if self.in_run else self.heartbeat_s)
            except Unauthorized as e:
                log.error("FedHealth refused the node key (%s). Create a key on the Lab Node page "
                          "and put it in FEDHEALTH_NODE_KEY.", e)
                self.connected = False
                self.sleep(60)
            except (urllib.error.URLError, OSError, RuntimeError, ValueError) as e:
                if self.connected is not False:
                    self.event("warn", f"Cannot reach FedHealth: {e}"[:300])
                self.connected = False
                log.warning("retrying in %s s", backoff)
                self.sleep(backoff)
                backoff = min(backoff * 2, 60)

    def sleep(self, seconds):
        end = time.monotonic() + seconds
        while not self.stopping and time.monotonic() < end:
            time.sleep(min(1, end - time.monotonic()))

    def stop(self, *_):
        if self.stopping:
            return
        self.stopping = True
        try:  # best effort: say goodbye so the dashboard shows why the node went quiet
            self.api.post("events", {"events": [{"at": now_iso(), "level": "info", "message": "Node stopped"}]})
        except Exception:  # noqa: BLE001
            pass


def main():
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                        format="%(asctime)s %(levelname)s %(message)s")
    url, key = os.environ.get("FEDHEALTH_URL", "").strip(), os.environ.get("FEDHEALTH_NODE_KEY", "").strip()
    if not url or not key:
        log.error("Set FEDHEALTH_URL and FEDHEALTH_NODE_KEY (see .env.example); create the key on the Lab Node page.")
        return 2
    if not url.startswith("https://"):
        log.warning("FEDHEALTH_URL is not https: traffic to FedHealth is not encrypted (fine only for local testing)")
    data_dir = os.environ.get("DATA_DIR", "/data")
    as_int = lambda name: int(os.environ[name]) if os.environ.get(name) else None  # noqa: E731
    ca = os.environ.get("FEDHEALTH_CA_CERT", "").strip() or None
    if ca and not Path(ca).is_file():
        log.error("FEDHEALTH_CA_CERT=%s does not exist", ca)
        return 2
    paillier = os.environ.get("FEDHEALTH_PAILLIER_KEY", "/keys/private.json").strip()
    node = Node(FedHealth(url, key, ca_cert=ca), data_dir, as_int("HEARTBEAT_S"), as_int("SCAN_S"), paillier_key=paillier)
    signal.signal(signal.SIGTERM, node.stop)
    signal.signal(signal.SIGINT, node.stop)
    node.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
