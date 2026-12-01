"""tools/citi_intake.py on a CITI-style export built from the frozen test split.

The file is laid out like a Pakistani lab export: patient identifiers, lab
column names ("TLC", "Hb", "PCV", "Platelets", ...), counts per mm3, a
diagnosis written in clinic wording, one impossible value and one diagnosis
outside the four classes. Because these are the 480 held-out test rows the
final evaluation already scored, the script must reproduce that accuracy
exactly: proof that its mapping, unit conversion and scoring are right.
"""
import json
import subprocess
import sys
from pathlib import Path

import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "Dataset" / "fedhealth_cbc_4class.csv"
PRIMARY = ROOT / "FYP_model_data_drive/FYP/four_class/four_class_v1/seed42/centralized/model"
INTERNAL = ROOT / "FYP_model_data_drive/FYP/four_class/four_class_v1/final_test/seed42_centralized_metrics.json"
pytestmark = pytest.mark.skipif(not (DATA.exists() and PRIMARY.exists() and INTERNAL.exists()),
                                reason="needs the dataset and the trained model bundle")

WORDING = {"healthy": "Normal study", "anemia": "Iron deficiency anaemia", "thalassemia": "Beta thalassaemia trait",
           "leukemia": "Acute myeloid leukaemia (AML)"}


def make_export(path):
    test = pd.read_csv(DATA)
    test = test[test.split == "test"].reset_index(drop=True)
    export = pd.DataFrame({
        "Patient Name": [f"Patient {i}" for i in range(len(test))],
        "MR No": [f"CITI-{100000 + i}" for i in range(len(test))],
        "Contact": ["0300-1234567"] * len(test),
        "Age": 30, "Gender": "F",
        "TLC (/mm3)": test.WBC * 1000,
        "RBC (mil/mm3)": test.RBC,
        "Hb (g/dL)": test.HGB,
        "PCV (%)": test.HCT,
        "MCV (fL)": test.MCV, "MCH (pg)": test.MCH, "MCHC (g/dL)": test.MCHC,
        "RDW-CV (%)": test.RDW,
        "Platelets (/mm3)": test.PLT * 1000,
        "Neutrophils (%)": test.NEUTp,
        "Final Diagnosis": test.label.map(WORDING),
    })
    extra = export.iloc[[0, 1]].copy()
    extra.loc[extra.index[0], "Hb (g/dL)"] = 74  # impossible value: must be set aside, not fixed
    extra.loc[extra.index[1], "Final Diagnosis"] = "Dengue fever"  # not one of the four classes
    pd.concat([export, extra], ignore_index=True).to_excel(path, index=False)
    return len(test)


def test_citi_intake_reproduces_the_frozen_test_result(tmp_path):
    export = tmp_path / "citi_export.xlsx"
    n = make_export(export)
    out = tmp_path / "out"
    run = subprocess.run([sys.executable, str(ROOT / "tools" / "citi_intake.py"), str(export), "--out", str(out), "--no-backup"],
                         capture_output=True, text=True, timeout=600)
    assert run.returncode == 0, run.stderr[-2000:]

    report = (out / "intake_report.md").read_text(encoding="utf-8")
    for col in ("Patient Name", "MR No", "Contact"):
        assert f"`{col}`" in report  # listed as removed
    clean = pd.read_csv(out / "clean_cbc.csv")
    for leaked in ("Patient", "CITI-1", "0300-1234567"):
        assert not any(leaked in open(f, encoding="utf-8").read() for f in out.glob("*.csv")), f"{leaked} leaked into an output"
    assert len(clean) == n + 1  # the impossible row is set aside; the dengue row is kept but unlabelled
    assert "HGB outside supported range" in report
    assert "`Dengue fever` × 1" in report
    assert clean.WBC.max() < 200  # counts per mm3 were converted to 10^3/uL

    result = json.loads((out / "evaluation.json").read_text())
    internal = json.loads(INTERNAL.read_text())["metrics"]
    primary = result["models"]["primary"]
    assert result["rows_evaluated"] == n
    assert primary["accuracy"] == pytest.approx(internal["accuracy"], abs=1e-9)
    assert primary["sick_called_healthy"] == internal["sick_called_healthy"]

    lab = pd.read_csv(out / "lab_client.csv")
    assert list(lab.columns[:3]) == ["row_id", "label", "subtype"] and set(lab.split) == {"train"} and len(lab) == n


def test_citi_intake_stops_when_a_unit_is_unknown(tmp_path):
    export = tmp_path / "citi_units.csv"
    pd.DataFrame({"Hb (mmol/L)": [8.1], "TLC (/mm3)": [7000], "Final Diagnosis": ["Normal"]}).to_csv(export, index=False)
    run = subprocess.run([sys.executable, str(ROOT / "tools" / "citi_intake.py"), str(export), "--out", str(tmp_path / "o"), "--no-backup"],
                         capture_output=True, text=True, timeout=300)
    assert run.returncode == 2
    assert "declare units for HGB" in run.stdout
