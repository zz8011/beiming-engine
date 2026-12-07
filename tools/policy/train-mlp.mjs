import { mulberry } from '../../engine/core/math.js';
import { quantizePolicyInput } from '../../engine/form/policy-mlp.js';

function forwardRow(fp, dims, activations, row) {
  for (let l = 0; l < fp.W.length; l++) {
    const n = dims[l], m = dims[l + 1], input = activations[l], output = activations[l + 1];
    const weights = fp.W[l], bias = fp.b[l], inputBase = row * n, outputBase = row * m;
    for (let o = 0; o < m; o++) {
      let sum = bias[o];
      const w = o * n;
      for (let i = 0; i < n; i++) sum += weights[w + i] * input[inputBase + i];
      output[outputBase + o] = l + 1 === dims.length - 1 ? sum : Math.max(0, sum);
    }
  }
}

export function forwardFp(fp, dims, x) {
  const activations = [x, ...dims.slice(1).map(n => new Float64Array(n))];
  forwardRow(fp, dims, activations, 0);
  return activations.at(-1)[0];
}

const temperature = 0.08;
function groupSoftmax(values, indices, result) {
  let max = -Infinity, sum = 0;
  for (const i of indices) max = Math.max(max, values[i]);
  for (const i of indices) { result[i] = Math.exp((values[i] - max) / temperature); sum += result[i]; }
  for (const i of indices) result[i] /= sum;
}

export function trainMlp({ dims, rows, epochs, seed }) {
  const rand = mulberry(seed), widths = dims.slice(1), N = rows.x.length;
  const W = widths.map((m, l) => {
    const bound = Math.sqrt(6 / (dims[l] + m));
    return Float64Array.from({ length: dims[l] * m }, () => (2 * rand() - 1) * bound);
  });
  const b = widths.map(n => new Float64Array(n)), fp = { W, b };
  const active = dims.map(n => new Float64Array(N * n)), deltas = dims.map(n => new Float64Array(n));
  const predicted = active.at(-1), targetProb = new Float64Array(N), predProb = new Float64Array(N);
  const groups = new Map();
  for (let i = 0; i < N; i++) {
    active[0].set(rows.x[i], i * dims[0]);
    const id = rows.group[i];
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(i);
  }
  for (const indices of groups.values()) groupSoftmax(rows.y, indices, targetProb);

  const zeros = params => params.map(a => new Float64Array(a.length));
  const dw = zeros(W), db = zeros(b), params = [...W, ...b], grads = [...dw, ...db];
  const moment = zeros(params), variance = zeros(params);
  for (let epoch = 0; epoch < epochs; epoch++) {
    for (const g of grads) g.fill(0);
    for (let row = 0; row < N; row++) forwardRow(fp, dims, active, row);
    for (const indices of groups.values()) groupSoftmax(predicted, indices, predProb);
    for (let row = 0; row < N; row++) {
      deltas[dims.length - 1][0] = 4 * (predicted[row] - rows.y[row]) / N
        + 0.15 * (predProb[row] - targetProb[row]) / (temperature * groups.size);
      for (let l = W.length - 1; l >= 0; l--) {
        const n = dims[l], m = dims[l + 1], input = active[l], start = row * n;
        const next = deltas[l + 1], prev = deltas[l], grad = dw[l], weights = W[l];
        prev.fill(0);
        for (let o = 0; o < m; o++) {
          const d = next[o];
          if (!d) continue;
          db[l][o] += d;
          const w = o * n;
          for (let i = 0; i < n; i++) {
            grad[w + i] += d * input[start + i];
            if (l > 0) prev[i] += d * weights[w + i];
          }
        }
        if (l > 0) for (let i = 0; i < n; i++) if (input[start + i] <= 0) prev[i] = 0;
      }
    }
    const lr = 3e-3 * 0.5 * (1 + Math.cos(Math.PI * epoch / epochs));
    const t = epoch + 1, c1 = 1 - 0.9 ** t, c2 = 1 - 0.999 ** t;
    for (let l = 0; l < params.length; l++) {
      const p = params[l], g = grads[l], m = moment[l], v = variance[l];
      for (let i = 0; i < p.length; i++) {
        m[i] = 0.9 * m[i] + (1 - 0.9) * g[i];
        v[i] = 0.999 * v[i] + (1 - 0.999) * g[i] * g[i];
        p[i] -= lr * (m[i] / c1 / (Math.sqrt(v[i] / c2) + 1e-8) + 1e-4 * p[i]);
      }
    }
  }
  return { fp };
}

export function quantizeMlp(fp, dims, trainX) {
  const inputLo = new Int8Array(dims[0]).fill(127), inputHi = new Int8Array(dims[0]).fill(-127);
  for (const row of trainX) {
    const q = quantizePolicyInput(row);
    for (let i = 0; i < q.length; i++) {
      inputLo[i] = Math.min(inputLo[i], q[i]);
      inputHi[i] = Math.max(inputHi[i], q[i]);
    }
  }
  const scales = [];
  const weights = fp.W.map((layer, l) => {
    let max = 0;
    for (const w of layer) max = Math.max(max, Math.abs(w));
    const s = max === 0 ? 1 : max / 127;
    scales.push(s / (l === 0 ? 127 : 32));
    return Int8Array.from(layer, w => {
      const q = w / s;
      return Math.max(-127, Math.min(127, q < 0 ? -Math.round(-q) : Math.round(q)));
    });
  });
  return { dims, weights, scales, biases: fp.b, inputLo, inputHi };
}
