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
