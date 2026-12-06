"""The Module 3 ANN in plain NumPy, for lab nodes that train without TensorFlow.

The lab node (Module 11) is a small container. TensorFlow alone would make it
more than ten times larger, and the federated network is small: Dense(64, relu)
-> Dropout -> Dense(32, relu) -> Dense(4, softmax), L2 on the hidden kernels.
This module trains exactly that network with the Keras conventions the rest of
FedHealth uses, so its weights drop straight into the Keras model and back:

  * weights are the Keras list [kernel_0, bias_0, kernel_1, bias_1, ...],
    kernels shaped (inputs, units), all float32;
  * loss = mean sparse categorical cross-entropy + sum(l2 * ||kernel||^2)
    (the Keras L2 regularizer is added per batch, not averaged);
  * inverted dropout during training only;
  * Adam with the Keras defaults (beta_1 0.9, beta_2 0.999, epsilon 1e-7),
    a fresh optimizer every round, as Module 4's LabClient does.

The architecture travels as a small JSON spec (see `spec_from_keras`), never as
code, so a node only ever runs this fixed network.
"""
import numpy as np

ACTIVATIONS = ("relu", "softmax")


def validate_spec(spec):
    """Check a network spec and return the list of weight shapes it implies."""
    if not isinstance(spec, dict) or not isinstance(spec.get("layers"), list):
        raise ValueError("Network spec must have an input size and a list of layers")
    n_in = spec.get("input")
    if not isinstance(n_in, int) or not 1 <= n_in <= 1000:
        raise ValueError("Invalid network input size")
    layers = spec["layers"]
    if not 1 <= len(layers) <= 8:
        raise ValueError("Unsupported number of layers")
    shapes = []
    for i, layer in enumerate(layers):
        units = layer.get("units")
        if not isinstance(units, int) or not 1 <= units <= 4096:
            raise ValueError(f"Invalid units in layer {i}")
        last = i == len(layers) - 1
        if layer.get("activation") != ("softmax" if last else "relu"):
            raise ValueError("Hidden layers must be relu and the output layer softmax")
        for key in ("l2", "dropout"):
            value = layer.get(key, 0)
            if not isinstance(value, (int, float)) or not 0 <= value < 1:
                raise ValueError(f"Invalid {key} in layer {i}")
        shapes += [(n_in, units), (units,)]
        n_in = units
    return shapes


def spec_from_keras(model):
    """Describe a Keras Dense/Dropout network as a JSON spec (server side only)."""
    layers, pending = [], None
    for layer in model.layers:
        kind = type(layer).__name__
        if kind == "InputLayer":
            continue
        if kind == "Dropout":
            if not layers:
                raise ValueError("Dropout before the first Dense layer is not supported")
            layers[-1]["dropout"] = float(layer.rate)
            continue
        if kind != "Dense":
            raise ValueError(f"Unsupported layer for lab-node training: {kind}")
        reg = layer.kernel_regularizer
        layers.append({
            "units": int(layer.units),
            "activation": layer.activation.__name__,
            "l2": float(reg.l2) if reg is not None and hasattr(reg, "l2") else 0.0,
            "dropout": 0.0,
        })
        pending = layer
    if pending is None:
        raise ValueError("No Dense layers")
    spec = {"input": int(model.input_shape[-1]), "layers": layers}
    validate_spec(spec)
    return spec


def init_weights(spec, seed):
    """Glorot-uniform kernels and zero biases (the Keras Dense defaults)."""
    rng = np.random.default_rng(seed)
    out = []
    for kernel, bias in zip(*[iter(validate_spec(spec))] * 2):
        limit = np.sqrt(6.0 / (kernel[0] + kernel[1]))
        out += [rng.uniform(-limit, limit, kernel).astype(np.float32), np.zeros(bias, np.float32)]
    return out


def check_weights(spec, weights):
    """Convert to float32 arrays and check shapes and values against the spec."""
    shapes = validate_spec(spec)
    if len(weights) != len(shapes):
        raise ValueError("Wrong number of weight tensors")
    out = []
    for i, (w, shape) in enumerate(zip(weights, shapes)):
        a = np.asarray(w, dtype=np.float32)
        if a.shape != shape:
            raise ValueError(f"Weight tensor {i} has shape {a.shape}, expected {shape}")
        if not np.isfinite(a).all():
            raise ValueError(f"Weight tensor {i} is not finite")
        out.append(a)
    return out


def _forward(spec, weights, X, *, rng=None):
    """Forward pass; with `rng`, applies inverted dropout and keeps what backprop needs."""
    cache = []
    h = X
    layers = spec["layers"]
    for i, layer in enumerate(layers):
        W, b = weights[2 * i], weights[2 * i + 1]
        z = h @ W + b
        if i == len(layers) - 1:
            z = z - z.max(axis=1, keepdims=True)
            e = np.exp(z)
            h_out = e / e.sum(axis=1, keepdims=True)
            mask = None
        else:
            h_out = np.maximum(z, 0)
            mask = None
            rate = layer.get("dropout", 0)
            if rng is not None and rate > 0:
                mask = (rng.random(h_out.shape) >= rate).astype(h_out.dtype) / (1 - rate)
                h_out = h_out * mask
        cache.append((h, z, mask))
        h = h_out
    return h, cache


def predict_proba(spec, weights, X):
    """Class probabilities for preprocessed rows (no dropout)."""
    weights = check_weights(spec, weights)
    probs, _ = _forward(spec, weights, np.asarray(X, dtype=np.float32))
    return probs


def loss(spec, weights, X, y):
    """Mean cross-entropy plus the L2 penalty, as Keras reports it."""
    weights = check_weights(spec, weights)
    probs = predict_proba(spec, weights, X)
    ce = -np.log(np.clip(probs[np.arange(len(y)), y], 1e-7, 1.0)).mean()
    reg = sum(layer.get("l2", 0) * float(np.sum(weights[2 * i].astype(np.float64) ** 2))
              for i, layer in enumerate(spec["layers"]))
    return float(ce + reg)


def train(spec, weights, X, y, *, epochs, batch_size, lr, seed):
    """Local training: minibatch Adam from `weights`; returns new float32 weights."""
    weights = [w.astype(np.float32).copy() for w in check_weights(spec, weights)]
    X = np.asarray(X, dtype=np.float32)
    y = np.asarray(y, dtype=np.int64)
    n_classes = spec["layers"][-1]["units"]
    if len(X) != len(y) or len(X) == 0:
        raise ValueError("Training data is empty or misaligned")
    if y.min() < 0 or y.max() >= n_classes:
        raise ValueError("Label outside the model's classes")
    if epochs < 1 or batch_size < 1 or not np.isfinite(lr) or lr <= 0:
        raise ValueError("Invalid training settings")
    rng = np.random.default_rng(seed)
    m = [np.zeros_like(w) for w in weights]
    v = [np.zeros_like(w) for w in weights]
    b1, b2, eps = 0.9, 0.999, 1e-7
    step = 0
    layers = spec["layers"]
    for _ in range(epochs):
        order = rng.permutation(len(X))
        for start in range(0, len(X), batch_size):
            idx = order[start:start + batch_size]
            xb, yb = X[idx], y[idx]
            probs, cache = _forward(spec, weights, xb, rng=rng)
            grad = probs.copy()
            grad[np.arange(len(yb)), yb] -= 1
            grad /= len(yb)
            grads = [None] * len(weights)
            for i in range(len(layers) - 1, -1, -1):
                h_in, z, _ = cache[i]
                W = weights[2 * i]
                grads[2 * i] = h_in.T @ grad + 2 * layers[i].get("l2", 0) * W
                grads[2 * i + 1] = grad.sum(axis=0)
                if i > 0:
                    grad = grad @ W.T
                    _, z_prev, mask_prev = cache[i - 1]
                    if mask_prev is not None:
                        grad = grad * mask_prev
                    grad = grad * (z_prev > 0)
            step += 1
            lr_t = lr * np.sqrt(1 - b2 ** step) / (1 - b1 ** step)
            for j, g in enumerate(grads):
                m[j] = b1 * m[j] + (1 - b1) * g
                v[j] = b2 * v[j] + (1 - b2) * g * g
                weights[j] = (weights[j] - lr_t * m[j] / (np.sqrt(v[j]) + eps)).astype(np.float32)
    if not all(np.isfinite(w).all() for w in weights):
        raise ValueError("Local training produced non-finite weights")
    return weights


def confusion(spec, weights, X, y):
    """Integer confusion matrix (rows: true class, columns: predicted)."""
    n = spec["layers"][-1]["units"]
    predicted = predict_proba(spec, weights, X).argmax(axis=1)
    matrix = np.zeros((n, n), dtype=np.int64)
    np.add.at(matrix, (np.asarray(y, dtype=np.int64), predicted), 1)
    return matrix


def preprocess(rows, prep):
    """Median-impute and standard-scale rows with shared statistics.

    `rows` is a list of lists of floats or None (feature order as in the
    contract); `prep` holds the shared preprocessor's statistics: median, mean
    and scale per feature. Same arithmetic as CBCPreprocessor.transform.
    """
    median = np.asarray(prep["median"], dtype=np.float64)
    mean = np.asarray(prep["mean"], dtype=np.float64)
    scale = np.asarray(prep["scale"], dtype=np.float64)
    X = np.array([[np.nan if v is None else float(v) for v in r] for r in rows], dtype=np.float64)
    if X.ndim != 2 or X.shape[1] != len(median):
        raise ValueError("Rows do not match the shared preprocessor")
    X = np.where(np.isnan(X), median, X)
    out = ((X - mean) / scale).astype(np.float32)
    if not np.isfinite(out).all():
        raise ValueError("Invalid preprocessed data")
    return out
