"""Intake and external validation for the CITI Lab CBC export.

One command turns the lab's file into FedHealth's four-class contract and, if
the file carries confirmed diagnoses, measures how the deployed models do on
this real, previously unseen local data (external validation):

    .venv\\Scripts\\python.exe tools\\citi_intake.py Dataset\\CITI\\<export>.xlsx
    .venv\\Scripts\\python.exe tools\\citi_intake.py <file.csv> --units units.json --sheet "CBC"

What it does
  1. Reads CSV or Excel (first sheet unless --sheet).
  2. Drops identifying columns (names, MR/registration numbers, CNIC, phone,
     address, dates of birth, ...). They are never written anywhere; each row
     gets a new sequential id.
  3. Maps the lab's column names to the 10 model values (WBC, RBC, HGB, HCT,
     MCV, MCH, MCHC, RDW-CV, PLT, NEUT%). Units come from --units (JSON
     {"WBC": "/mm3", ...}), from a unit in the header such as "WBC (x10^3/uL)",
     or from a "units row" directly under the header; each unit must be one of
     the unit options FedHealth accepts.
  4. Converts and range-checks every value with the same rules as the API and
     model (fedhealth_ml.preprocess.normalize_units). A row with an impossible
     value is set aside with the reason, never "fixed".
  5. Maps the diagnosis column (if any) to healthy / anemia / thalassemia /
     leukemia; other diagnoses are reported and left out of the evaluation.
  6. Scores every accepted row with the primary model (and the backup model),
     and with confirmed diagnoses reports accuracy, macro-F1, per-class
     recall/precision, sick-called-healthy, calibration and the confusion
     matrix, next to the internal held-out test result.

Outputs go to run-results/citi/<timestamp>/ (git-ignored):
  intake_report.md      what was read, mapped, dropped and why
  clean_cbc.csv         accepted rows in canonical units + label (no identifiers)
  predictions.csv       per-row scores from the primary model
  evaluation.json/.md   external-validation results (only with diagnoses)
  lab_client.csv        labelled rows in the federated lab-client format
                        (row_id,label,subtype,<10 features>,split=train),
                        ready to give one Docker lab client as its real data

Nothing here changes the deployed model, the database or the training data.
"""
import argparse
import json
import re
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from fedhealth_ml import schema  # noqa: E402
from fedhealth_ml.preprocess import normalize_units  # noqa: E402
from fedhealth_ml.artifacts import load_bundle  # noqa: E402
from fedhealth_ml.metrics import evaluate  # noqa: E402

RUN_DIR = ROOT / "FYP_model_data_drive/FYP/four_class/four_class_v1"
PRIMARY = RUN_DIR / "seed42/centralized/model"
BACKUP = RUN_DIR / "seed52/centralized/model"
INTERNAL_TEST = RUN_DIR / "final_test/seed42_centralized_metrics.json"
CONTRACT = json.loads((ROOT / "Module 1-2 Merged Backend/src/contract/cbcContract.json").read_text(encoding="utf-8"))

# Column names seen on Pakistani CBC reports and LIMS exports -> model feature.
# Matching ignores case, spaces, dots, brackets and units in the header.
ALIASES = {
    "WBC": ["wbc", "tlc", "totalleucocytecount", "totalleukocytecount", "whitebloodcells", "whitecellcount", "leucocytes", "leukocytes", "totalwbc", "wbccount"],
    "RBC": ["rbc", "redbloodcells", "redcellcount", "rbccount", "erythrocytes", "totalrbc"],
    "HGB": ["hgb", "hb", "haemoglobin", "hemoglobin", "hbconc"],
    "HCT": ["hct", "pcv", "haematocrit", "hematocrit", "packedcellvolume"],
    "MCV": ["mcv", "meancellvolume", "meancorpuscularvolume"],
    "MCH": ["mch", "meancellhaemoglobin", "meancellhemoglobin", "meancorpuscularhaemoglobin", "meancorpuscularhemoglobin"],
    "MCHC": ["mchc", "meancellhaemoglobinconcentration", "meancellhemoglobinconcentration", "meancorpuscularhaemoglobinconcentration", "meancorpuscularhemoglobinconcentration"],
    "RDW": ["rdw", "rdwcv", "redcelldistributionwidth", "redcelldistributionwidthcv"],
    "PLT": ["plt", "platelets", "plateletcount", "platelet", "plts"],
    "NEUTp": ["neut", "neutp", "neutrophils", "neutrophil", "neutrophilspercent", "neutrophilpercent", "neut%", "polymorphs", "polys", "neutrophilsperc"],
}
# Columns that look like a model value but are not (e.g. RDW-SD in fL, absolute neutrophils).
NOT_FEATURES = ["rdwsd", "neutabs", "absoluteneutrophil", "anc", "neut#", "mpv", "pdw", "pct", "plcr", "lymph", "mono", "eos", "baso"]
IDENTIFIER = re.compile(r"(name|patient|mr ?no|mrn|reg(istration)?( ?no)?|cnic|nic|phone|mobile|contact|address|dob|birth|"
                        r"email|father|husband|guardian|lab ?no|sample ?id|barcode|visit ?id|ref(erence)? ?(no|id)|^id$)", re.I)
DIAGNOSIS_COLUMNS = ["diagnosis", "finaldiagnosis", "confirmeddiagnosis", "label", "condition", "class", "impression", "disease", "result"]
LABELS = [  # first match wins; text is lower-cased
    ("leukemia", r"leuk|leuc|\ball\b|\baml\b|\bcml\b|\bcll\b|blast"),
    ("thalassemia", r"thal|\bbtt\b|hbh|hb ?e"),
    ("anemia", r"an(a)?emi|\bida\b|iron def|b12|folate"),
    ("healthy", r"healthy|normal|\bnad\b|no abnormal|within normal|\bwnl\b|control"),
]
OPTIONAL_CONTEXT = {"age": r"^age", "sex": r"^(sex|gender)$"}


def key(text):
    """Header text reduced to letters, digits and %, with any unit in brackets removed."""
    text = re.sub(r"[\(\[].*?[\)\]]", "", str(text))
    return re.sub(r"[^a-z0-9%#]", "", text.lower())


def header_unit(text):
    m = re.search(r"[\(\[]\s*([^\)\]]+?)\s*[\)\]]", str(text))
    return m.group(1) if m else None


def accepted_unit(feature, unit):
    """The unit as FedHealth spells it if it is one of the accepted options, else None."""
    if unit is None or str(unit).strip() == "":
        return None
    try:
        normalize_units({feature: CONTRACT["plausible_ranges"][feature][0] * 1.0001}, [feature], units={feature: str(unit)})
    except ValueError as exc:
        if "Unsupported unit" in str(exc):
            return None
    return str(unit).strip()


def map_label(value):
    text = str(value).strip().lower()
    if not text or text == "nan":
        return None
    for label, pattern in LABELS:
        if re.search(pattern, text):
            return label
    return None


def read_table(path, sheet):
    if path.suffix.lower() in {".xlsx", ".xls"}:
        return pd.read_excel(path, sheet_name=sheet or 0, dtype=object)
    for enc in ("utf-8-sig", "cp1252"):
        try:
            return pd.read_csv(path, dtype=object, encoding=enc)
        except UnicodeDecodeError:
            continue
    raise ValueError("Could not read the CSV (unknown text encoding)")


def to_number(value):
    """'147,000' -> 147000.0; '' / '-' / 'N/A' -> NaN; anything else non-numeric -> None (rejected)."""
    if value is None or (isinstance(value, float) and np.isnan(value)):
        return np.nan
    text = str(value).strip().replace(" ", "")
    if text in {"", "-", "--", "na", "n/a", "NA", "N/A", "nil", "Nil"}:
        return np.nan
    text = re.sub(r"^[<>]=?", "", text)
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d+)?", text):
        text = text.replace(",", "")
    try:
        return float(text)
    except ValueError:
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file", type=Path)
    ap.add_argument("--sheet", default=None, help="Excel sheet name (default: the first sheet)")
    ap.add_argument("--units", type=Path, default=None, help='JSON {"WBC": "/mm3", ...} for columns without a unit in the header')
    ap.add_argument("--columns", type=Path, default=None, help='JSON {"Lab column name": "WBC", ...} to override automatic matching')
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--no-backup", action="store_true", help="score with the primary model only")
    args = ap.parse_args()

    out = args.out or ROOT / "run-results" / "citi" / time.strftime("%Y%m%d-%H%M%S")
    out.mkdir(parents=True, exist_ok=True)
    report = [f"# CITI intake report\n", f"Source file: `{args.file.name}` (read {time.strftime('%Y-%m-%d %H:%M')})\n"]

    raw = read_table(args.file, args.sheet)
    raw.columns = [str(c).strip() for c in raw.columns]
    report.append(f"Rows read: **{len(raw)}**, columns: {len(raw.columns)}\n")

    # 1. Identifying columns are dropped before anything else happens.
    dropped_ids = [c for c in raw.columns if IDENTIFIER.search(c) and key(c) not in {a for v in ALIASES.values() for a in v}]
    raw = raw.drop(columns=dropped_ids)
    report.append("## Identifying columns removed\n" + ("\n".join(f"- `{c}`" for c in dropped_ids) or "- none found") + "\n")

    # 2. Map columns to model values.
    overrides = json.loads(args.columns.read_text()) if args.columns else {}
    mapping = {}
    for col in raw.columns:
        k = key(col)
        if col in overrides:
            mapping[overrides[col]] = col
            continue
        if any(k.startswith(n) for n in NOT_FEATURES):
            continue
        for feature, names in ALIASES.items():
            if k in names and feature not in mapping:
                mapping[feature] = col
                break
    missing = [f for f in schema.FEATURES if f not in mapping]

    # Optional "units row" directly under the header (first data row is all text units).
    units_row = None
    if len(raw) and all(to_number(raw.iloc[0][mapping[f]]) is None for f in mapping if f in mapping and pd.notna(raw.iloc[0][mapping[f]])):
        candidate = {f: raw.iloc[0][mapping[f]] for f in mapping}
        if sum(accepted_unit(f, u) is not None for f, u in candidate.items()) >= max(1, len(mapping) // 2):
            units_row = candidate
            raw = raw.iloc[1:].reset_index(drop=True)

    given_units = json.loads(args.units.read_text()) if args.units else {}
    units, unit_problems = {}, []
    for f, col in mapping.items():
        unit = given_units.get(f) or header_unit(col) or (units_row or {}).get(f)
        ok = accepted_unit(f, unit)
        if ok:
            units[f] = ok
        else:
            unit_problems.append(f"- {f} (`{col}`): unit {unit!r} is not one FedHealth accepts; "
                                 f"options: {', '.join(o['label'] for o in CONTRACT['unit_options'][f])}")
    report.append("## Column mapping\n| Model value | Lab column | Unit |\n|---|---|---|\n" + "\n".join(
        f"| {f} | `{mapping[f]}` | {units.get(f, '**missing**')} |" for f in schema.FEATURES if f in mapping) + "\n")
    if missing:
        report.append("Not found in the file (the model fills these with training medians): " + ", ".join(missing) + "\n")
    if unit_problems:
        report.append("## Units that need to be declared\n" + "\n".join(unit_problems)
                      + "\n\nRun again with `--units units.json`, e.g. `{\"WBC\": \"/mm3\", \"PLT\": \"/mm3\"}`.\n")
        (out / "intake_report.md").write_text("\n".join(report), encoding="utf-8")
        print(f"Stopped: declare units for {', '.join(p.split(' ')[1] for p in unit_problems)}. Report: {out / 'intake_report.md'}")
        sys.exit(2)

    diag_col = next((c for c in raw.columns if key(c) in DIAGNOSIS_COLUMNS), None)

    # 3. Convert, range-check and label each row.
    accepted, rejected, unmapped_labels = [], [], {}
    for i, row in raw.iterrows():
        record, problem = {}, None
        for f in schema.FEATURES:
            if f not in mapping:
                continue
            v = to_number(row[mapping[f]])
            if v is None:
                problem = f"{f} is not a number ({row[mapping[f]]!r})"
                break
            if not np.isnan(v):
                record[f] = v
        if problem is None and len(record) < 5:
            problem = f"only {len(record)} of the 10 values present"
        canonical = None
        if problem is None:
            try:
                canonical = normalize_units(record, units={f: units[f] for f in record})
            except ValueError as exc:
                problem = str(exc)
        if problem:
            rejected.append({"row": i + 2, "reason": problem})
            continue
        label = None
        if diag_col is not None:
            label = map_label(row[diag_col])
            if label is None and str(row[diag_col]).strip() not in {"", "nan"}:
                unmapped_labels[str(row[diag_col]).strip()] = unmapped_labels.get(str(row[diag_col]).strip(), 0) + 1
        accepted.append({"row_id": len(accepted) + 1, "label": label,
                         **{f: (None if np.isnan(canonical[f]) else round(float(canonical[f]), 4)) for f in schema.FEATURES}})

    clean = pd.DataFrame(accepted, columns=["row_id", "label", *schema.FEATURES])
    clean.to_csv(out / "clean_cbc.csv", index=False)
    report.append(f"## Rows\n- accepted: **{len(clean)}**\n- set aside: **{len(rejected)}**\n")
    if rejected:
        reasons = pd.Series([r["reason"].split(" (")[0].split(";")[0] for r in rejected]).value_counts()
        report.append("Most common reasons:\n" + "\n".join(f"- {n} × {r}" for r, n in reasons.head(10).items()) + "\n")
        pd.DataFrame(rejected).to_csv(out / "rows_set_aside.csv", index=False)
    if diag_col:
        counts = clean.label.value_counts(dropna=False)
        report.append(f"## Diagnoses (column `{diag_col}`)\n" + "\n".join(
            f"- {('not one of the four classes' if pd.isna(k) else k)}: {v}" for k, v in counts.items()) + "\n")
        if unmapped_labels:
            report.append("Diagnoses not mapped to a model class (left out of the evaluation):\n" + "\n".join(
                f"- `{k}` × {v}" for k, v in sorted(unmapped_labels.items(), key=lambda kv: -kv[1])[:20]) + "\n")
    else:
        report.append("## Diagnoses\nNo diagnosis column found, so accuracy cannot be measured; predictions are still produced.\n")

    if clean.empty:
        (out / "intake_report.md").write_text("\n".join(report), encoding="utf-8")
        print(f"No usable rows. Report: {out / 'intake_report.md'}")
        sys.exit(3)

    # 4. Score with the deployed models (read-only).
    X = clean[schema.FEATURES].astype(float)
    models = [("primary", PRIMARY)] + ([] if args.no_backup else [("backup", BACKUP)])
    scored = {}
    for name, path in models:
        prep, hybrid, meta = load_bundle(path)
        scored[name] = (meta["version"], hybrid.predict_proba(prep.transform(X)))
    version, p = scored["primary"]
    preds = clean[["row_id", "label"]].copy()
    for j, c in enumerate(schema.CLASSES):
        preds[f"score_{c}"] = np.round(p[:, j], 4)
    preds["predicted"] = [schema.CLASSES[k] for k in p.argmax(axis=1)]
    preds.to_csv(out / "predictions.csv", index=False)
    report.append(f"## Predictions\nPrimary model `{version}` predicted: " + ", ".join(
        f"{c} {int((preds.predicted == c).sum())}" for c in schema.CLASSES) + "\n")

    # 5. External validation when diagnoses exist.
    labelled = clean.label.notna().to_numpy()
    if labelled.sum() >= 1:
        y = clean.label[labelled].map({c: i for i, c in enumerate(schema.CLASSES)}).to_numpy(dtype="int64")
        internal = json.loads(INTERNAL_TEST.read_text()).get("metrics", {}) if INTERNAL_TEST.exists() else {}
        internal.setdefault("test_rows", sum(internal.get("per_class", {}).get(c, {}).get("support", 0) for c in schema.CLASSES) or 480)
        results = {"rows_evaluated": int(labelled.sum()), "class_counts": {c: int((y == i).sum()) for i, c in enumerate(schema.CLASSES)},
                   "models": {}, "internal_test": {k: internal.get(k) for k in ("accuracy", "macro_f1", "sick_called_healthy", "ece_15_bins", "test_rows")}}
        for name, (ver, probs) in scored.items():
            m = evaluate(y, probs[labelled])
            results["models"][name] = {"version": ver, **{k: m[k] for k in ("accuracy", "macro_f1", "balanced_accuracy", "sick_called_healthy",
                                                                             "log_loss", "ece_15_bins", "per_class", "confusion_matrix")}}
        (out / "evaluation.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
        prim = results["models"]["primary"]
        present = [c for c in schema.CLASSES if results["class_counts"][c]]
        md = [f"# External validation on CITI Lab data\n",
              f"{results['rows_evaluated']} rows with a confirmed diagnosis: " + ", ".join(f"{c} {results['class_counts'][c]}" for c in schema.CLASSES) + "\n",
              "| | Accuracy | Macro-F1 | Sick called healthy | Calibration error (ECE) |\n|---|---|---|---|---|",
              *[f"| {n} model `{r['version']}` | {r['accuracy']:.1%} | {r['macro_f1']:.3f} | {r['sick_called_healthy']} | {r['ece_15_bins']:.3f} |"
                for n, r in results["models"].items()],
              f"| internal held-out test ({internal.get('test_rows', 480)} rows, for comparison) | {internal.get('accuracy', float('nan')):.1%} | "
              f"{internal.get('macro_f1', float('nan')):.3f} | {internal.get('sick_called_healthy')} | {internal.get('ece_15_bins', float('nan')):.3f} |\n",
              "## Per class (primary model)\n| Class | Rows | Recall | Precision | F1 |\n|---|---|---|---|---|",
              *[f"| {c} | {prim['per_class'][c]['support']} | {prim['per_class'][c]['recall']:.1%} | {prim['per_class'][c]['precision']:.1%} | {prim['per_class'][c]['f1']:.3f} |"
                for c in schema.CLASSES],
              "\n## Confusion matrix (primary model; rows = confirmed, columns = predicted)\n| | " + " | ".join(schema.CLASSES) + " |\n|---|" + "---|" * 4,
              *[f"| **{c}** | " + " | ".join(str(v) for v in prim["confusion_matrix"][i]) + " |" for i, c in enumerate(schema.CLASSES)],
              "\nNotes: the CITI rows were never used for training or model selection, so this is an external test. "
              + ("Classes absent from the file (" + ", ".join(c for c in schema.CLASSES if c not in present) + ") have no recall. " if len(present) < 4 else "")
              + "Accuracy depends on the class mix of the file; per-class recall and sick-called-healthy are the safer comparison.\n"]
        (out / "evaluation.md").write_text("\n".join(md), encoding="utf-8")
        report.append(f"## External validation\nSee `evaluation.md`: primary accuracy **{prim['accuracy']:.1%}**, macro-F1 {prim['macro_f1']:.3f}, "
                      f"sick called healthy {prim['sick_called_healthy']}.\n")

        # 6. Federated lab-client file (labelled rows only, Module 3 data format).
        lab = clean[labelled].copy()
        lab.insert(2, "subtype", lab.label)
        lab["split"] = "train"
        lab[["row_id", "label", "subtype", *schema.FEATURES, "split"]].to_csv(out / "lab_client.csv", index=False)
        report.append(f"`lab_client.csv`: {len(lab)} labelled rows in the lab-client format, for one Docker lab client.\n")

    report.append("\nThe deployed model, the database and the training data were not changed.\n")
    (out / "intake_report.md").write_text("\n".join(report), encoding="utf-8")
    print(f"Accepted {len(clean)} rows, set aside {len(rejected)}. Results in {out}")
    if (out / "evaluation.md").exists():
        print((out / "evaluation.md").read_text(encoding="utf-8").split("## Per class")[0])


if __name__ == "__main__":
    main()
