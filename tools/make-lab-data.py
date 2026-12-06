#!/usr/bin/env python3
"""Cut the public FedHealth CBC dataset into three non-overlapping lab slices, so
three demo labs each hold different data (and a different mix of conditions).

Only the 'train' rows are used (the node trains on those), so the validation and
test rows stay with the server's held-out evaluation.

  python tools/make-lab-data.py                 # writes dist/lab-data/<lab>/
  python tools/make-lab-data.py --out some/dir

Each slice goes in the folder a lab's node reads. The slices use different file
types on purpose, to show the node reads both:
  citi-lab      1 CSV file
  idc           1 Excel workbook (.xlsx)
  chughtai-lab  2 CSV files (e.g. two months of exports)
These are public, synthetic-source demo rows: no real patient data.
"""
import argparse
import csv
import random
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FEATURES = ["WBC", "RBC", "HGB", "HCT", "MCV", "MCH", "MCHC", "RDW", "PLT", "NEUTp"]
COLUMNS = ["row_id", "label", *FEATURES, "split"]
# Share of each condition's rows that goes to each lab (each row sums to 1):
# the labs see different case mixes, as real labs do.
SHARES = {
    "anemia":      {"citi-lab": 0.40, "idc": 0.35, "chughtai-lab": 0.25},
    "thalassemia": {"citi-lab": 0.25, "idc": 0.30, "chughtai-lab": 0.45},
    "leukemia":    {"citi-lab": 0.30, "idc": 0.40, "chughtai-lab": 0.30},
    "healthy":     {"citi-lab": 0.35, "idc": 0.30, "chughtai-lab": 0.35},
}
PREFIX = {"citi-lab": "CIT", "idc": "IDC", "chughtai-lab": "CHG"}


def write_csv(path, rows):
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=COLUMNS)
        w.writeheader()
        w.writerows(rows)


def write_xlsx(path, rows):
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "CBC"
    ws.append(COLUMNS)
    for r in rows:
        ws.append([r["row_id"], r["label"], *[float(r[f]) for f in FEATURES], r["split"]])
    wb.save(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "dist" / "lab-data"))
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    out = Path(args.out)
    with (ROOT / "Dataset" / "fedhealth_cbc_4class.csv").open(newline="", encoding="utf-8-sig") as fh:
        train = [r for r in csv.DictReader(fh) if r["split"] == "train"]
    rng = random.Random(args.seed)
    slices = {lab: [] for lab in PREFIX}
    for label, shares in SHARES.items():
        rows = [r for r in train if r["label"] == label]
        rng.shuffle(rows)
        start = 0
        labs = list(shares)
        for i, lab in enumerate(labs):
            end = len(rows) if i == len(labs) - 1 else start + round(len(rows) * shares[lab])
            slices[lab].extend(rows[start:end])
            start = end
    for lab, rows in slices.items():
        rng.shuffle(rows)
        rows = [{**{c: r[c] for c in COLUMNS if c not in ("row_id", "split")},
                 "row_id": f"{PREFIX[lab]}-{i:04d}", "split": "train"} for i, r in enumerate(rows, 1)]
        folder = out / lab
        folder.mkdir(parents=True, exist_ok=True)
        for old in list(folder.glob("*.csv")) + list(folder.glob("*.xlsx")):
            old.unlink()
        if lab == "idc":
            write_xlsx(folder / "idc-cbc-export.xlsx", rows)
        elif lab == "chughtai-lab":
            half = len(rows) // 2
            write_csv(folder / "chughtai-cbc-part1.csv", rows[:half])
            write_csv(folder / "chughtai-cbc-part2.csv", rows[half:])
        else:
            write_csv(folder / "citi-cbc-export.csv", rows)
        mix = {c: sum(r["label"] == c for r in rows) for c in SHARES}
        print(f"{lab:13s} {len(rows):4d} rows  {mix}  -> {folder}")
    assert sum(len(v) for v in slices.values()) == len(train)


if __name__ == "__main__":
    main()
