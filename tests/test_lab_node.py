"""Module 11 lab node: data checks (counts only) and the reports it sends."""
import importlib.util
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("node_agent", ROOT / "Module 11 Lab Node" / "node_agent.py")
node_agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(node_agent)

HEADER = "row_id,label,WBC,RBC,HGB,HCT,MCV,MCH,MCHC,RDW,PLT,NEUTp,split\n"
GOOD = "{id},anemia,6.1,3.9,8.7,28.0,72.0,22.3,31.0,17.5,310,58.0,train\n"


def write(tmp_path, name, text):
    (tmp_path / name).write_text(text, encoding="utf-8")


def test_check_row_mirrors_training_rules():
    base = dict(zip(HEADER.strip().split(","), GOOD.format(id=1).strip().split(",")))
    assert node_agent.check_row(base) is None
    assert node_agent.check_row({**base, "label": "iron_deficiency"}) == node_agent.R_LABEL
    assert node_agent.check_row({**base, "HGB": "abc"}) == node_agent.R_NUMERIC
    assert node_agent.check_row({**base, "WBC": "9010"}) == node_agent.R_RANGE  # raw count, not 10^3/uL
    assert node_agent.check_row({**base, "PLT": "nan"}) == node_agent.R_RANGE
    assert node_agent.check_row({**base, **{f: "" for f in node_agent.schema.FEATURES}}) == node_agent.R_EMPTY
    assert node_agent.check_row({**base, "split": "test"}) == node_agent.R_SPLIT
    assert node_agent.check_row({**base, "HCT": ""}) is None  # a missing value is imputed, not rejected


def test_scan_counts_only(tmp_path):
    write(tmp_path, "a.csv", HEADER + GOOD.format(id=1) + GOOD.format(id=2) + GOOD.format(id=2)
          + "3,healthy,7,4.8,14,42,88,29,33,13,250,55,train\n" + "4,,7,4.8,14,42,88,29,33,13,250,55,train\n")
    write(tmp_path, "b.csv", "label,HGB\nanemia,9\n")  # missing CBC columns
    write(tmp_path, "notes.txt", "ignored")
    s = node_agent.scan(tmp_path)
    assert s["files"] == 2 and s["rows_total"] == 6 and s["rows_accepted"] == 3
    flagged = {f["reason"]: f["count"] for f in s["flagged"]}
    assert flagged == {node_agent.R_DUPLICATE: 1, node_agent.R_LABEL: 1, node_agent.R_COLUMNS: 1}
    assert s["by_label"] == [{"condition": "healthy", "count": 1}, {"condition": "anemia", "count": 2}]
    text = json.dumps(s)
    assert "6.1" not in text and "row_id" not in text  # no values or identifiers leave the node


def test_scan_reads_excel_like_csv(tmp_path):
    openpyxl = pytest.importorskip("openpyxl")
    cols = HEADER.strip().split(",")
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(cols)
    ws.append([1, "anemia", 6.1, 3.9, 8.7, 28.0, 72.0, 22.3, 31.0, 17.5, 310, 58.0, "train"])  # numeric cells
    ws.append([2, "healthy", 7, 4.8, 14, 42, 88, 29, 33, 13, 250, 55, None])                  # empty split cell
    ws.append([3, "", 7, 4.8, 14, 42, 88, 29, 33, 13, 250, 55, "train"])                       # no label
    ws2 = wb.create_sheet("second")
    ws2.append(cols)
    ws2.append([4, "leukemia", 40, 3.5, 9, 30, 85, 27, 32, 16, 80, 20, "train"])
    wb.save(tmp_path / "lab.xlsx")
    (tmp_path / "~$lab.xlsx").write_bytes(b"lock file")  # Excel's lock file is ignored
    write(tmp_path, "more.csv", HEADER + GOOD.format(id=9))
    s, rows, labels = node_agent.scan(tmp_path, collect=True)
    assert s["files"] == 2 and s["rows_total"] == 5 and s["rows_accepted"] == 4
    assert {f["reason"]: f["count"] for f in s["flagged"]} == {node_agent.R_LABEL: 1}
    assert sorted(labels) == ["anemia", "anemia", "healthy", "leukemia"]
    assert all(len(r) == 10 for r in rows)
    assert node_agent.data_signature(tmp_path)  # change detection sees the workbook


def test_scan_flags_corrupt_workbook(tmp_path):
    (tmp_path / "bad.xlsx").write_bytes(b"not a real workbook")
    s = node_agent.scan(tmp_path)
    assert s["rows_accepted"] == 0 and s["flagged"][0]["reason"].startswith("Unreadable file")


def test_scan_empty_folder(tmp_path):
    assert node_agent.scan(tmp_path) == {"files": 0, "rows_total": 0, "rows_accepted": 0, "flagged": [], "by_label": []}



# ---- PDF CBC reports (made-up values; layout of a printed "Complete Blood Picture") ----
REPORT = """Name: (ignored)   MR No: 12345
Gender: Female
Age: 30 year
Test Name Results Previous Results Units Reference Ranges
Haemoglobin 9.1 gm/dL Male : 13-17
WBC Count (TLC) 15,900 /uL Adult : 4,000 - 10,000
Polymorphs 81 % 40 - 80
Total RBC 4.66 millions/ul Male : 4.5 - 5.5
HCT 29.2 % Male : 40 - 50
MCV 62.6 fl 76 - 96
MCH 19.6 pg 27 - 32
MCHC 31.2 gm/dL 31.5 - 34.5
RDW-CV 17.0 % 11.6 - 14.6
Platelet Count 2,30,000 /uL 1,50,000 - 4,10,000
Absolute Neutrophil Count 12900 /uL Adult : 2000 - 7000
Comments: - Neutrophil Leukocytosis. - Microcytic Hypochromic anemia. - Please
correlate clinically.
Machine Remarks: (Mindray BC-780)
"""


def test_parse_cbc_report_reads_values_in_canonical_units():
    row = node_agent.parse_cbc_report(REPORT)
    assert {f: row[f] for f in node_agent.schema.FEATURES} == {
        "HGB": "9.1", "WBC": "15.9", "NEUTp": "81", "RBC": "4.66", "HCT": "29.2", "MCV": "62.6",
        "MCH": "19.6", "MCHC": "31.2", "RDW": "17", "PLT": "230"}
    assert row["label"] == "anemia" and "_reason" not in row
    assert node_agent.check_row(row) is None
    assert "12345" not in json.dumps(row)  # identifiers on the report are not read


@pytest.mark.parametrize("comment,label", [
    ("- Microcytic Hypochromic anemia. - Please correlate clinically.", "anemia"),
    ("- Mixed Deficiency Anaemia.", "anemia"),
    ("- Normocytic normochromic blood picture.", "healthy"),
    ("- Normocytic normochromic blood picture. - Please correlate clinically.", "healthy"),
    ("- Beta Thalassemia trait.", "thalassemia"),
    ("- Blasts seen. Acute leukaemia.", "leukemia"),
    # hedged or outside the four classes: not used for training
    ("- Microcytic hypochromic blood picture. - Erythrocytosis. Advised - Hb-Electrophoresis to rule out Thalassemia trait.", None),
    ("- Normocytic normochromic blood picture. - Mild thrombocytopenia.", None),
    ("- Neutrophil leukocytosis. - Please correlate clinically.", None),
    ("", None),
])
def test_label_from_comment_is_conservative(comment, label):
    assert node_agent.label_from_comment(comment) == label


def test_parse_cbc_report_flags_reports_it_cannot_use():
    no_comment = REPORT.split("Comments:")[0]
    assert node_agent.parse_cbc_report(no_comment)["_reason"] == node_agent.R_PDF_NO_DIAGNOSIS
    assert node_agent.parse_cbc_report("Page 1 of 1\nNo results")["_reason"] == node_agent.R_PDF_NO_VALUES
    explicit = node_agent.parse_cbc_report(no_comment + "Final diagnosis: Thalassaemia\n")
    assert explicit["label"] == "thalassemia" and "_reason" not in explicit


def _pdf(lines):
    """A minimal one-page PDF with one text line per entry (Helvetica)."""
    esc = lambda t: t.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")  # noqa: E731
    stream = "BT /F1 9 Tf 40 800 Td 11 TL " + " ".join(f"({esc(l)}) Tj T*" for l in lines) + " ET"
    objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, offsets = "%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{o}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n" + "".join(f"{o:010d} 00000 n \n" for o in offsets)
    return (out + f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").encode("latin-1")


def test_scan_reads_pdf_reports_alongside_csv(tmp_path):
    pytest.importorskip("pypdf")
    (tmp_path / "1.pdf").write_bytes(_pdf(REPORT.replace("\ncorrelate", " correlate").splitlines()))
    (tmp_path / "2.pdf").write_bytes(_pdf(REPORT.split("Comments:")[0].splitlines()))  # no diagnosis
    (tmp_path / "3.pdf").write_bytes(b"%PDF-1.4 broken")
    write(tmp_path, "more.csv", HEADER + GOOD.format(id=9))
    s, rows, labels = node_agent.scan(tmp_path, collect=True)
    assert s["files"] == 4 and s["rows_total"] == 3 and s["rows_accepted"] == 2
    flagged = {f["reason"]: f["count"] for f in s["flagged"]}
    assert flagged[node_agent.R_PDF_NO_DIAGNOSIS] == 1 and any(r.startswith("Unreadable file (3.pdf)") for r in flagged)
    assert labels == ["anemia", "anemia"]
    assert rows[0] == [15.9, 4.66, 9.1, 29.2, 62.6, 19.6, 31.2, 17.0, 230.0, 81.0]

def test_node_reports_heartbeat_summary_and_events(tmp_path):
    write(tmp_path, "a.csv", HEADER + GOOD.format(id=1))
    received = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append((self.path, self.headers["Authorization"], body))
            reply = {"heartbeat_s": 30, "summary_s": 600, "lab": {"name": "Test lab"}} if self.path.endswith("heartbeat") else {"ok": True}
            data = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        api = node_agent.FedHealth(f"http://127.0.0.1:{server.server_port}/api", "fhn_" + "a" * 43)
        node = node_agent.Node(api, str(tmp_path))
        node.sleep = lambda s: node.stop()  # one loop iteration, then stop
        node.run()
    finally:
        server.shutdown()
    paths = [p for p, _, _ in received]
    assert paths[0] == "/api/node/heartbeat" and "/api/node/summary" in paths and "/api/node/events" in paths
    assert all(auth == "Bearer fhn_" + "a" * 43 for _, auth, _ in received)
    summary = next(b for p, _, b in received if p.endswith("summary"))
    assert summary["rows_accepted"] == 1
    messages = [e["message"] for p, _, b in received if p.endswith("events") for e in b["events"]]
    assert messages[0].startswith("Node started") and any(m.startswith("Data check: 1 rows") for m in messages)
    assert messages[-1] == "Node stopped"


@pytest.mark.parametrize("missing", ["FEDHEALTH_URL", "FEDHEALTH_NODE_KEY"])
def test_refuses_to_start_without_config(monkeypatch, missing):
    monkeypatch.setenv("FEDHEALTH_URL", "http://x/api")
    monkeypatch.setenv("FEDHEALTH_NODE_KEY", "fhn_x")
    monkeypatch.delenv(missing)
    assert node_agent.main() == 2
