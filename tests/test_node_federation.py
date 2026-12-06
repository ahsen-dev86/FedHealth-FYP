"""Federated training across lab nodes: NumPy ANN, node round logic, server aggregation.

Paillier tests need `phe` (Module 5 requirements) and the Keras parity test needs
TensorFlow; each is skipped where the package is missing (both run in Docker).
"""
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
for sub in ("Module 4 FL", "Module 5 Encryption", "Module 11 Lab Node"):
    sys.path.insert(0, str(ROOT / sub))
sys.path.insert(0, str(ROOT))

import numpy_ann  # noqa: E402
import fl_client  # noqa: E402
from aggregation import weights_sha256  # noqa: E402

spec_nf = importlib.util.spec_from_file_location("network_federation", ROOT / "Module 4 FL" / "network_federation.py")
network_federation = importlib.util.module_from_spec(spec_nf)
spec_nf.loader.exec_module(network_federation)

SPEC = {"input": 10, "layers": [
    {"units": 64, "activation": "relu", "l2": 1e-4, "dropout": 0.3},
    {"units": 32, "activation": "relu", "l2": 1e-4, "dropout": 0.0},
    {"units": 4, "activation": "softmax", "l2": 0.0, "dropout": 0.0},
]}
PREP = {"median": [7.0, 4.6, 13.0, 40.0, 88.0, 29.0, 33.0, 13.5, 250.0, 58.0],
        "mean": [7.2, 4.5, 12.5, 38.0, 85.0, 28.0, 32.5, 14.5, 260.0, 57.0],
        "scale": [3.0, 0.8, 2.5, 6.0, 9.0, 4.0, 1.5, 2.5, 90.0, 12.0]}
CLASSES = ["healthy", "anemia", "thalassemia", "leukemia"]


def lab_rows(seed, n=120):
    """Synthetic CBC-like rows whose label depends on HGB/MCV/WBC (for learning tests)."""
    rng = np.random.default_rng(seed)
    rows, labels = [], []
    for _ in range(n):
        c = rng.integers(0, 4)
        hgb = [14.5, 9.0, 10.5, 11.0][c] + rng.normal(0, .6)
        mcv = [88, 74, 64, 90][c] + rng.normal(0, 3)
        wbc = [7, 6.5, 7.5, 45][c] + rng.normal(0, 1.5)
        rbc = [4.8, 3.9, 5.6, 3.6][c] + rng.normal(0, .2)
        r = [wbc, rbc, hgb, hgb * 3, mcv, hgb / rbc * 10, 33, 13 + c, 250, 58]
        if rng.random() < .1:
            r[3] = None  # missing values are imputed
        rows.append(r)
        labels.append(CLASSES[c])
    return rows, labels


def task(weights, kind="fit", rnd=1, encryption=None, cipher=None, total=None):
    inp = {"weights": [w.tolist() for w in weights], "sha256": weights_sha256(weights)} if cipher is None \
        else {"cipher": cipher, "total": total}
    return {"run_id": "00000000-0000-4000-8000-000000000001", "round": rnd, "total_rounds": 3, "kind": kind,
            "spec": SPEC, "preprocessor": PREP, "preprocessor_sha256": "a" * 64,
            "config": {"local_epochs": 3, "lr": 3e-3, "batch_size": 32, "seed": 42},
            "encryption": encryption or {"scheme": "none"}, "input": inp}


def test_gradients_match_finite_differences():
    spec = {"input": 3, "layers": [{"units": 5, "activation": "relu", "l2": 1e-2, "dropout": 0},
                                   {"units": 3, "activation": "softmax", "l2": 0, "dropout": 0}]}
    w = [x.astype(np.float64) for x in numpy_ann.init_weights(spec, 1)]
    rng = np.random.default_rng(2)
    X, y = rng.normal(size=(8, 3)), rng.integers(0, 3, 8)
    # One Adam step with a tiny lr moves each weight by about -lr * sign(gradient).
    stepped = numpy_ann.train(spec, w, X, y, epochs=1, batch_size=8, lr=1e-6, seed=0)
    base = numpy_ann.loss(spec, w, X, y)
    for t in range(len(w)):
        for idx in list(np.ndindex(w[t].shape))[:4]:
            plus = [a.copy() for a in w]
            plus[t][idx] += 1e-4
            numeric = (numpy_ann.loss(spec, plus, X, y) - base) / 1e-4
            moved = float(stepped[t][idx]) - float(np.float32(w[t][idx]))
            if abs(numeric) > 1e-3:
                assert np.sign(moved) == -np.sign(numeric)


def test_training_learns_and_keeps_keras_layout():
    rows, labels = lab_rows(0, 400)
    X = numpy_ann.preprocess(rows, PREP)
    y = np.array([CLASSES.index(c) for c in labels])
    w0 = numpy_ann.init_weights(SPEC, 42)
    w1 = numpy_ann.train(SPEC, w0, X, y, epochs=20, batch_size=32, lr=3e-3, seed=1)
    assert [a.shape for a in w1] == [(10, 64), (64,), (64, 32), (32,), (32, 4), (4,)]
    assert all(a.dtype == np.float32 for a in w1)
    assert numpy_ann.loss(SPEC, w1, X, y) < numpy_ann.loss(SPEC, w0, X, y) * 0.5
    assert np.trace(numpy_ann.confusion(SPEC, w1, X, y)) / len(y) > 0.9


def test_preprocess_imputes_then_scales():
    X = numpy_ann.preprocess([[None] * 10, PREP["mean"]], PREP)
    expected = (np.array(PREP["median"]) - PREP["mean"]) / PREP["scale"]
    assert np.allclose(X[0], expected, atol=1e-6) and np.allclose(X[1], 0)
    with pytest.raises(ValueError):
        numpy_ann.preprocess([[1.0] * 9], PREP)


def test_node_round_plaintext():
    rows, labels = lab_rows(1)
    w0 = numpy_ann.init_weights(SPEC, 7)
    body = fl_client.run_task(task(w0), rows, labels)
    assert body["received_sha256"] == weights_sha256(w0)
    assert body["eval"]["rows"] == 120 and sum(map(sum, body["eval"]["confusion"])) == 120
    fit = body["fit"]
    returned = numpy_ann.check_weights(SPEC, fit["weights"])
    assert fit["returned_sha256"] == weights_sha256(returned) and fit["train_rows"] == 120
    assert "cipher" not in fit
    # Only counts, fingerprints and weights: the update has no per-row content.
    assert set(body) == {"run_id", "round", "received_sha256", "preprocessor_sha256", "eval", "fit"}
    assert set(fit) == {"train_rows", "settings", "train_seconds", "encrypt_seconds", "weights", "returned_sha256"}
    final = fl_client.run_task(task(returned, kind="evaluate", rnd=4), rows, labels)
    assert "fit" not in final


def test_node_refuses_tampered_or_impossible_rounds():
    rows, labels = lab_rows(1)
    t = task(numpy_ann.init_weights(SPEC, 7))
    t["input"]["sha256"] = "0" * 64
    with pytest.raises(fl_client.Decline, match="fingerprint"):
        fl_client.run_task(t, rows, labels)
    with pytest.raises(fl_client.Decline, match="no rows"):
        fl_client.run_task(task(numpy_ann.init_weights(SPEC, 7)), [], [])
    enc = task(numpy_ann.init_weights(SPEC, 7), encryption={"scheme": "paillier", "key_id": "ab" * 8}, cipher="{}", total=1)
    with pytest.raises(fl_client.Decline, match="no Paillier private key"):
        fl_client.run_task(enc, rows, labels)


def test_server_fedavg_two_labs():
    w0 = numpy_ann.init_weights(SPEC, 3)
    updates, trained = [], []
    for lab, seed in (("lab-a", 1), ("lab-b", 2)):
        rows, labels = lab_rows(seed, 60 + 40 * seed)
        body = fl_client.run_task(task(w0), rows, labels)
        trained.append((numpy_ann.check_weights(SPEC, body["fit"]["weights"]), body["fit"]["train_rows"]))
        updates.append({"lab": lab, "count": body["fit"]["train_rows"], "weights": body["fit"]["weights"],
                        "received_sha256": body["received_sha256"], "returned_sha256": body["fit"]["returned_sha256"],
                        "preprocessor_sha256": "a" * 64})
    out = network_federation.aggregate({"encryption": "none", "spec": SPEC, "input_sha256": weights_sha256(w0),
                                        "preprocessor_sha256": "a" * 64, "updates": updates})
    total = sum(n for _, n in trained)
    expected = [sum(w[i].astype(np.float64) * n for w, n in trained) / total for i in range(6)]
    assert out["total"] == total == 240
    assert all(np.allclose(np.asarray(a, np.float32), e.astype(np.float32)) for a, e in zip(out["weights"], expected))
    # A lab that trained from another network is refused.
    bad = dict(updates[1], received_sha256="f" * 64)
    with pytest.raises(ValueError):
        network_federation.aggregate({"encryption": "none", "spec": SPEC, "input_sha256": weights_sha256(w0),
                                      "preprocessor_sha256": "a" * 64, "updates": [updates[0], bad]})


def test_paillier_round_trip_server_stays_blind():
    pytest.importorskip("phe")
    import paillier_utils as pu
    pub, priv = pu.generate_keypair(n_length=1024)
    kid = fl_client.key_id(pub.n)
    enc = {"scheme": "paillier", "key_id": kid}
    w0 = numpy_ann.init_weights(SPEC, 3)
    updates, plain = [], []
    for lab, seed in (("lab-a", 1), ("lab-b", 2)):
        rows, labels = lab_rows(seed, 50)
        body = fl_client.run_task(task(w0, encryption=enc), rows, labels, priv)
        assert "weights" not in body["fit"] and body["fit"]["encrypt_seconds"] is not None
        # The node encrypts what it trained; check by decrypting here (a lab could).
        plain.append((pu.decrypt_weights(priv, pu.deserialize_encrypted(pub, body["fit"]["cipher"].encode())), 50))
        updates.append({"lab": lab, "count": 50, "cipher": body["fit"]["cipher"], "received_sha256": body["received_sha256"]})
    # The server aggregates with the PUBLIC modulus only.
    out = network_federation.aggregate({"encryption": "paillier", "spec": SPEC, "public_n": str(pub.n), "updates": updates})
    assert out["total"] == 100 and out["aggregator_saw_plaintext"] is False
    # Next round: a lab decrypts the sum and divides by N.
    rows, labels = lab_rows(1, 50)
    nxt = fl_client.run_task(task(w0, rnd=2, encryption=enc, cipher=out["cipher"], total=out["total"]), rows, labels, priv)
    expected = [(a.astype(np.float64) * 50 + b.astype(np.float64) * 50) / 100 for a, b in zip(plain[0][0], plain[1][0])]
    assert nxt["received_sha256"] == weights_sha256([e.astype(np.float32) for e in expected])
    # A node holding another key declines instead of guessing.
    _, other = pu.generate_keypair(n_length=1024)
    with pytest.raises(fl_client.Decline, match="different key"):
        fl_client.run_task(task(w0, rnd=2, encryption=enc, cipher=out["cipher"], total=100), rows, labels, other)


def test_numpy_network_matches_keras():
    tf = pytest.importorskip("tensorflow")
    from fedhealth_ml import models
    ann = models.build_ann(10, 4)
    spec = numpy_ann.spec_from_keras(ann)
    assert spec == SPEC
    X = np.random.default_rng(0).normal(size=(32, 10)).astype(np.float32)
    assert np.allclose(np.asarray(ann(X, training=False)), numpy_ann.predict_proba(spec, ann.get_weights(), X), atol=1e-5)
    del tf
