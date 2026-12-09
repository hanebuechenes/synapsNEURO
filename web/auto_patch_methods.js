// 10 zusätzliche Auto-Patch-Methoden für synapsNeuro

function clamp(v, min, max) {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : (v > max ? max : v);
}

function getNodeId(node, idx) {
  if (!node) return `node_${idx}`;
  return String(node.nid ?? node.id ?? node.name ?? `node_${idx}`);
}

function getNodeEnergy(node, idx) {
  const raw = node?.mean_energy ?? node?.energy ?? node?.vitality;
  const num = Number(raw);
  if (Number.isFinite(num)) return clamp(num, 0, 1);
  return clamp(0.25 + ((idx * 17) % 50) / 100, 0.1, 0.9);
}

function makeCable(fromNode, toNode, idxA, idxB, {
  srcChannel = 'cv0',
  dstChannel = 'cv0',
  amount = 0.45,
  mode = 'cv',
  method = 'ring_chain',
} = {}) {
  return {
    id: `ap_${method}_${idxA}_${idxB}_${srcChannel}_${dstChannel}`,
    from: getNodeId(fromNode, idxA),
    to: getNodeId(toNode, idxB),
    srcChannel,
    dstChannel,
    amount: clamp(amount, 0.05, 1.0),
    mode,
    method,
    autoPatched: true,
  };
}

export const AUTO_PATCH_METHODS = {
  ring_chain(nodes = [], { amount = 0.45 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      cables.push(makeCable(nodes[i], nodes[next], i, next, {
        srcChannel: `cv${i % 4}`,
        dstChannel: `cv${(i + 1) % 4}`,
        amount,
        mode: 'cv',
        method: 'ring_chain',
      }));
    }
    return cables;
  },

  star_hub(nodes = [], { amount = 0.50, hubIndex = 0, returnLink = true } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    const hub = clamp(hubIndex, 0, n - 1);
    for (let i = 0; i < n; i++) {
      if (i === hub) continue;
      cables.push(makeCable(nodes[hub], nodes[i], hub, i, {
        srcChannel: `cv${i % 4}`,
        dstChannel: 'cv0',
        amount,
        mode: 'cv',
        method: 'star_hub',
      }));
      if (returnLink) {
        cables.push(makeCable(nodes[i], nodes[hub], i, hub, {
          srcChannel: 'cv1',
          dstChannel: `cv${(i % 3) + 1}`,
          amount: amount * 0.45,
          mode: 'cv',
          method: 'star_hub',
        }));
      }
    }
    return cables;
  },

  bi_reciprocal(nodes = [], { amount = 0.42 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    for (let i = 0; i < n - 1; i += 2) {
      const a = i;
      const b = i + 1;
      cables.push(makeCable(nodes[a], nodes[b], a, b, {
        srcChannel: 'cv0',
        dstChannel: 'cv1',
        amount,
        mode: 'cv',
        method: 'bi_reciprocal',
      }));
      cables.push(makeCable(nodes[b], nodes[a], b, a, {
        srcChannel: 'cv1',
        dstChannel: 'cv0',
        amount: amount * 0.85,
        mode: 'cv',
        method: 'bi_reciprocal',
      }));
    }
    if (n > 2 && n % 2 === 1) {
      cables.push(makeCable(nodes[n - 1], nodes[0], n - 1, 0, {
        srcChannel: 'cv2',
        dstChannel: 'cv2',
        amount: amount * 0.6,
        mode: 'cv',
        method: 'bi_reciprocal',
      }));
    }
    return cables;
  },

  harmonic_tree(nodes = [], { amount = 0.55 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    for (let i = 0; i < n; i++) {
      const left = 2 * i + 1;
      const right = 2 * i + 2;
      const depthScale = Math.max(0.35, 1.0 - Math.floor(Math.log2(i + 1)) * 0.18);
      if (left < n) {
        cables.push(makeCable(nodes[i], nodes[left], i, left, {
          srcChannel: 'cv0',
          dstChannel: 'cv0',
          amount: amount * depthScale,
          mode: 'cv',
          method: 'harmonic_tree',
        }));
      }
      if (right < n) {
        cables.push(makeCable(nodes[i], nodes[right], i, right, {
          srcChannel: 'cv2',
          dstChannel: 'cv1',
          amount: amount * depthScale * 0.8,
          mode: 'cv',
          method: 'harmonic_tree',
        }));
      }
    }
    return cables;
  },

  energy_gradient(nodes = [], { amount = 0.48 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    const ranked = nodes
      .map((node, idx) => ({ node, idx, energy: getNodeEnergy(node, idx) }))
      .sort((a, b) => b.energy - a.energy);

    for (let i = 0; i < ranked.length - 1; i++) {
      const high = ranked[i];
      const low = ranked[i + 1];
      const diff = clamp(Math.abs(high.energy - low.energy) + 0.25, 0.2, 1.0);
      cables.push(makeCable(high.node, low.node, high.idx, low.idx, {
        srcChannel: 'cv0',
        dstChannel: 'cv1',
        amount: amount * diff,
        mode: 'cv',
        method: 'energy_gradient',
      }));
    }
    return cables;
  },

  phase_quadrature(nodes = [], { amount = 0.40 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    for (let i = 0; i < n; i++) {
      const target = (i + 2) % n;
      if (target === i) continue;
      cables.push(makeCable(nodes[i], nodes[target], i, target, {
        srcChannel: `cv${i % 4}`,
        dstChannel: `cv${(i + 2) % 4}`,
        amount,
        mode: 'cv',
        method: 'phase_quadrature',
      }));
    }
    return cables;
  },

  fibonacci_graph(nodes = [], { amount = 0.44 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    const fib = [1, 2, 3, 5, 8, 13];
    for (let i = 0; i < n; i++) {
      const step = fib[i % fib.length];
      const target = (i + step) % n;
      if (target === i) continue;
      cables.push(makeCable(nodes[i], nodes[target], i, target, {
        srcChannel: 'cv1',
        dstChannel: `cv${(step % 3) + 1}`,
        amount: amount * (1.0 - (step % 4) * 0.08),
        mode: 'cv',
        method: 'fibonacci_graph',
      }));
    }
    return cables;
  },

  sparse_drift(nodes = [], { amount = 0.28 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    const step = Math.max(2, Math.floor(n / 2));
    for (let i = 0; i < n; i += step) {
      const target = (i + 1) % n;
      cables.push(makeCable(nodes[i], nodes[target], i, target, {
        srcChannel: 'cv2',
        dstChannel: 'cv2',
        amount,
        mode: 'cv',
        method: 'sparse_drift',
      }));
    }
    return cables;
  },

  cross_matrix(nodes = [], { amount = 0.36 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    const mid = Math.max(1, Math.floor(n / 2));
    for (let i = 0; i < mid; i++) {
      for (let j = mid; j < n; j++) {
        cables.push(makeCable(nodes[i], nodes[j], i, j, {
          srcChannel: 'cv0',
          dstChannel: 'cv2',
          amount: amount * 0.75,
          mode: 'cv',
          method: 'cross_matrix',
        }));
        cables.push(makeCable(nodes[j], nodes[i], j, i, {
          srcChannel: 'cv3',
          dstChannel: 'cv1',
          amount: amount * 0.55,
          mode: 'cv',
          method: 'cross_matrix',
        }));
      }
    }
    return cables;
  },

  gate_web(nodes = [], { amount = 0.52 } = {}) {
    const cables = [];
    const n = nodes.length;
    if (n < 2) return cables;
    for (let i = 0; i < n; i++) {
      const target = (i + 1) % n;
      cables.push(makeCable(nodes[i], nodes[target], i, target, {
        srcChannel: 'gate',
        dstChannel: 'cv1',
        amount,
        mode: 'gate',
        method: 'gate_web',
      }));
    }
    return cables;
  },
};

export const AUTO_PATCH_METHOD_NAMES = Object.keys(AUTO_PATCH_METHODS);

export function buildAutoPatchCables(nodes = [], method = 'ring_chain', opts = {}) {
  const fn = AUTO_PATCH_METHODS[method] || AUTO_PATCH_METHODS.ring_chain;
  return fn(nodes, opts);
}
