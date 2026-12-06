"""Federated training on a lab node (Module 11, phases 2 and 3).

The node asks FedHealth for its task each round (GET /node/fl/task), trains the
shared network on the lab's own rows, and sends back only its update:

  * plaintext runs: the updated weights and their SHA-256 fingerprint;
  * Paillier runs: the weights encrypted with the federation's public key
    (Module 5). FedHealth adds ciphertexts without decrypting; next round the
    node decrypts the sum with the private key it holds and divides by N.

With every task the node also scores the network it RECEIVED on its own rows and
reports the integer confusion matrix (counts only), so progress is visible even
when FedHealth cannot see the weights. Patient rows never leave the node.

Training uses the NumPy port of the Module 3 ANN (Module 4 FL/numpy_ann.py), the
Module 4 weight fingerprint and the Module 5 Paillier helpers, unchanged.
"""
import hashlib
import json
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
for sub in ("Module 4 FL", "Module 5 Encryption"):
    sys.path.insert(0, str(ROOT / sub))

import numpy_ann  # noqa: E402
from aggregation import weights_sha256  # noqa: E402


class Decline(Exception):
    """The node cannot take part in this round; the message says why (no patient data)."""


def key_id(n):
    """Public fingerprint of a Paillier modulus (same as the server's keyIdFromN)."""
    return hashlib.sha256(str(int(n)).encode("utf-8")).hexdigest()[:16]


def load_private_key(path):
    """Load Module 5's private.json; returns (private_key, info) or (None, info)."""
    path = Path(path)
    if not path.is_file():
        return None, {"scheme": "none", "key_bits": None, "key_loaded": False, "key_id": None}
    import paillier_utils as pu
    priv = pu.load_private_key(path)
    n = priv.public_key.n
    return priv, {"scheme": "paillier", "key_bits": n.bit_length(), "key_loaded": True, "key_id": key_id(n)}


def _received_weights(task, private_key):
    """The global network this round starts from, as float32 arrays."""
    spec, inp = task["spec"], task["input"]
    if "weights" in inp:
        weights = numpy_ann.check_weights(spec, inp["weights"])
        if weights_sha256(weights) != inp.get("sha256"):
            raise Decline("the network received does not match its fingerprint")
        return weights
    # Paillier: E(sum n_i * w_i) from the server; decrypt and divide by N here.
    want = task["encryption"].get("key_id")
    if private_key is None:
        raise Decline(f"this run is encrypted (key {want}) but the node has no Paillier private key")
    if key_id(private_key.public_key.n) != want:
        raise Decline(f"this run uses Paillier key {want}; the node holds a different key")
    import paillier_utils as pu
    total = int(inp["total"])
    if total < 1:
        raise Decline("invalid example total for the encrypted aggregate")
    model = pu.deserialize_encrypted(private_key.public_key, inp["cipher"].encode("utf-8"))
    return numpy_ann.check_weights(spec, pu.decrypt_weights(private_key, model, divisor=total))


def run_task(task, rows, labels, private_key=None):
    """Do one round's work. `rows`/`labels` are the lab's accepted training rows.

    Returns the body for POST /node/fl/update. Raises Decline when the node
    cannot take part (the reason is sent to FedHealth; it contains no data).
    """
    from fedhealth_ml import schema
    spec, cfg = task["spec"], task["config"]
    numpy_ann.validate_spec(spec)
    if not rows:
        raise Decline("no rows in the data folder are ready for training")
    if spec["input"] != len(schema.FEATURES) or spec["layers"][-1]["units"] != len(schema.CLASSES):
        raise Decline("the network does not match this node's four-class contract")

    received = _received_weights(task, private_key)
    X = numpy_ann.preprocess(rows, task["preprocessor"])
    y = np.asarray([schema.CLASSES.index(label) for label in labels], dtype=np.int64)

    matrix = numpy_ann.confusion(spec, received, X, y)
    body = {
        "run_id": task["run_id"],
        "round": task["round"],
        "received_sha256": weights_sha256(received),
        "preprocessor_sha256": task["preprocessor_sha256"],
        "eval": {"rows": int(len(y)), "confusion": matrix.tolist(), "loss": numpy_ann.loss(spec, received, X, y)},
    }
    if task["kind"] == "evaluate":
        return body

    t0 = time.time()
    trained = numpy_ann.train(spec, received, X, y, epochs=int(cfg["local_epochs"]), batch_size=int(cfg["batch_size"]),
                              lr=float(cfg["lr"]), seed=int(cfg["seed"]) + 1009 * int(task["round"]))
    fit = {
        "train_rows": int(len(y)),
        "settings": {"local_epochs": cfg["local_epochs"], "lr": cfg["lr"], "batch_size": cfg["batch_size"], "seed": cfg["seed"]},
        "train_seconds": round(time.time() - t0, 3),
        "encrypt_seconds": None,
    }
    if task["encryption"]["scheme"] == "paillier":
        if private_key is None or key_id(private_key.public_key.n) != task["encryption"].get("key_id"):
            raise Decline("this run is encrypted but the node does not hold the run's Paillier key")
        import paillier_utils as pu
        e0 = time.time()
        fit["cipher"] = pu.serialize_encrypted(pu.encrypt_weights(private_key.public_key, trained)).decode("utf-8")
        fit["encrypt_seconds"] = round(time.time() - e0, 3)
    else:
        fit["weights"] = [w.tolist() for w in trained]
        fit["returned_sha256"] = weights_sha256(trained)
    body["fit"] = fit
    return body


def describe(task):
    """One line for the node's activity log."""
    enc = "encrypted" if task["encryption"]["scheme"] == "paillier" else "plaintext"
    if task["kind"] == "evaluate":
        return f"Final evaluation of run {task['run_id'][:8]}"
    return f"Round {task['round']} of {task['total_rounds']} ({enc})"


def dumps(body):
    return json.dumps(body, separators=(",", ":"))
