"""Server-side steps of federated training across real lab nodes (Module 11).

The backend (src/services/networkFederation.js) coordinates the rounds over
HTTPS; this script does the numeric work it should not do in JavaScript. It
reads one JSON request on stdin and writes one JSON answer on stdout:

  init       Start a run: the network spec, the starting weights (the deployed
             Module 3 ANN, or a seeded fresh network), and the shared
             preprocessor's statistics, so every lab scales features identically.
  aggregate  End a round.
             * plaintext: the Module 4 integrity checks and example-weighted
               FedAvg (aggregation.aggregate_updates), then the new global
               network is scored on the held-out validation split;
             * Paillier: the Module 5 blind aggregation. Only the public key is
               used: the server computes E(sum n_i * w_i) and never decrypts.
               The labs, which hold the private key, decrypt and divide by N.

    python "Module 4 FL/network_federation.py" init < request.json

Nothing here writes files, registers or deploys a model; a networked run is a
recorded experiment, like the live demonstration.
"""
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "Module 5 Encryption"))

import numpy_ann  # noqa: E402
from aggregation import aggregate_updates, weights_sha256  # noqa: E402


def _lists(weights):
    return [np.asarray(w, dtype=np.float32).tolist() for w in weights]


def _metrics(y, probs):
    from fedhealth_ml import schema
    from fedhealth_ml.metrics import evaluate
    m = evaluate(np.asarray(y), probs)
    recall = m.get("per_class_recall") or []
    if not isinstance(recall, dict):
        recall = dict(zip(schema.CLASSES, recall))
    return {
        "accuracy": float(m["accuracy"]), "macro_f1": float(m["macro_f1"]),
        "log_loss": float(m["log_loss"]), "sick_called_healthy": int(m["sick_called_healthy"]),
        "per_class_recall": {c: float(recall[c]) for c in schema.CLASSES if c in recall},
        "rows": int(len(y)),
    }


def _validation(model_dir, spec, weights):
    """Score a plaintext global network on the held-out validation split."""
    from fedhealth_ml.data import Dataset
    from fedhealth_ml.preprocess import CBCPreprocessor
    from fedhealth_ml.training import DEFAULT_CSV, DEFAULT_PROVENANCE
    if not Path(DEFAULT_CSV).exists():
        return None
    prep = CBCPreprocessor.load(Path(model_dir) / "preprocessor.joblib")
    X, y = Dataset(DEFAULT_CSV, DEFAULT_PROVENANCE).xy("val", prep)
    return _metrics(y, numpy_ann.predict_proba(spec, weights, X))


def init(req):
    from fedhealth_ml.data import sha256
    from fedhealth_ml.preprocess import CBCPreprocessor
    model_dir = Path(req["model_dir"])
    prep = CBCPreprocessor.load(model_dir / "preprocessor.joblib")
    import tensorflow as tf
    ann = tf.keras.models.load_model(model_dir / "ann.keras", compile=False)
    spec = numpy_ann.spec_from_keras(ann)
    if req.get("start") == "scratch":
        weights = numpy_ann.init_weights(spec, int(req.get("seed", 42)))
    else:
        weights = numpy_ann.check_weights(spec, ann.get_weights())
    # The NumPy network must reproduce the Keras one before labs train with it.
    X = np.random.default_rng(0).normal(size=(64, spec["input"])).astype(np.float32)
    keras_probs = np.asarray(ann(X, training=False)) if req.get("start") != "scratch" else None
    if keras_probs is not None and not np.allclose(keras_probs, numpy_ann.predict_proba(spec, weights, X), atol=1e-5):
        raise ValueError("NumPy network does not match the Keras model")
    return {
        "spec": spec,
        "weights": _lists(weights),
        "input_sha256": weights_sha256(weights),
        "parameters": int(sum(w.size for w in weights)),
        "preprocessor": {
            "median": prep.imputer.statistics_.astype(float).tolist(),
            "mean": prep.scaler.mean_.astype(float).tolist(),
            "scale": prep.scaler.scale_.astype(float).tolist(),
        },
        "preprocessor_sha256": sha256(model_dir / "preprocessor.joblib"),
        "validation": _validation(model_dir, spec, weights),
    }


def aggregate(req):
    spec = req["spec"]
    updates = req["updates"]
    if req["encryption"] == "paillier":
        import paillier_utils as pu
        pub = pu.public_key_from_dict({"n": req["public_n"]})
        shapes = [list(s) for s in numpy_ann.validate_spec(spec)]
        n_weights = int(sum(int(np.prod(s)) for s in shapes))
        received = {u["received_sha256"] for u in updates}
        if len(received) != 1:
            raise ValueError("Labs decrypted different global networks this round")
        models = []
        for u in updates:
            enc = pu.deserialize_encrypted(pub, u["cipher"].encode("utf-8"))
            if enc["shapes"] != shapes or len(enc["enc"]) != n_weights:
                raise ValueError(f"Wrong ciphertext layout from {u['lab']}")
            models.append((enc, int(u["count"])))
        summed = pu.homomorphic_weighted_sum(models)
        return {
            "cipher": pu.serialize_encrypted(summed).decode("utf-8"),
            "total": int(sum(n for _, n in models)),
            "aggregator_saw_plaintext": False,
        }

    reference = numpy_ann.init_weights(spec, 0)  # shapes and dtypes only
    checked = []
    for u in updates:
        layers = numpy_ann.check_weights(spec, u["weights"])
        checked.append((u["lab"], layers, int(u["count"]), {
            "train_rows": int(u["count"]),
            "preprocessor_sha256": u["preprocessor_sha256"],
            "received_sha256": u["received_sha256"],
            "returned_sha256": u["returned_sha256"],
        }))
    averaged, trace = aggregate_updates(
        checked, reference, [u["lab"] for u in updates],
        expected_input_sha256=req["input_sha256"], preprocessor_sha256=req["preprocessor_sha256"])
    return {
        "weights": _lists(averaged),
        "sha256": trace["aggregated_sha256"],
        "total": trace["total_examples"],
        "validation": _validation(req["model_dir"], spec, averaged) if req.get("model_dir") else None,
    }


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        req = json.loads(sys.stdin.read() or "{}")
        if command == "init":
            out = init(req)
        elif command == "aggregate":
            out = aggregate(req)
        else:
            raise ValueError("usage: network_federation.py init|aggregate < request.json")
        sys.stdout.write(json.dumps({"ok": True, **out}))
    except Exception as exc:  # the backend records the message on the run
        sys.stdout.write(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
