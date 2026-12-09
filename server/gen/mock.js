// 自由造形の模擬プロバイダー。GPU も外部通信も使わず、決まった作り方の「有機的な塊」を GLB で返す。
// 実際の生成モデルではない: 指示文の内容は形に反映されない（指示文は、形の種を決めるためだけに使う）。
// 目的は、生成 → 不信入力としての読み取り → 検査 → アセット化 → 大きさ合わせ → 書き出し、の経路を
// 実物の生成モデルや有料 API なしで通しで確かめられるようにすること。出力は実物と同じく GLB のバイト列で返し、
// 受け取る側は実物と同じ検証を通す（模擬だからといって近道を作らない）。
import { toGlb } from '../../shared/geometry/export.js';
import { defineProvider } from '../../shared/gen/providers.js';

export const MOCK_MESH_MODEL = 'mock-blob-v1';
export const MOCK_MESH_NOTE = '模擬の自由造形です。決まった作り方の形を返しており、指示の内容は形に反映していません（実際の生成モデルは未接続です）。';

/** 文字列から決まる種（FNV-1a）。 */
function seedOf(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 中心から見て星形（どの方向にも 1 回だけ表面と交わる）の閉じた曲面。構成上、閉じていて自己交差しない。
 * 大きさは 1 前後の無次元（実物の生成モデルの出力と同じく、mm ではない）。
 */
export function blobMesh(seed, { around = 56, stacks = 28 } = {}) {
  const random = prng(seed);
  const lobes = 2 + Math.floor(random() * 3);
  const phase = [random(), random(), random()].map((value) => value * Math.PI * 2);
  const tall = 0.8 + random() * 0.6;
  const lean = (random() - 0.5) * 0.3;
  const radius = (theta, phi) => 1
    + 0.18 * Math.sin(lobes * theta + phase[0]) * Math.sin(phi)
    + 0.12 * Math.sin(2 * phi + phase[1])
    + 0.07 * Math.cos(3 * theta + phase[2]) * Math.sin(phi) ** 2;
  const point = (theta, phi) => {
    const r = radius(theta, phi);
    const z = r * Math.cos(phi) * tall;
    return [r * Math.sin(phi) * Math.cos(theta) + lean * z, r * Math.sin(phi) * Math.sin(theta), z];
  };
  const v = [point(0, Math.PI)]; // 下の極
  for (let j = 1; j < stacks; j++) {
    const phi = Math.PI * (1 - j / stacks);
    for (let i = 0; i < around; i++) v.push(point(Math.PI * 2 * i / around, phi));
  }
  v.push(point(0, 0)); // 上の極
  const top = v.length - 1;
  const ring = (j, i) => 1 + (j - 1) * around + (i % around);
  const f = [];
  for (let i = 0; i < around; i++) {
    f.push([0, ring(1, i + 1), ring(1, i)]);
    for (let j = 1; j < stacks - 1; j++) {
      f.push([ring(j, i), ring(j, i + 1), ring(j + 1, i + 1)]);
      f.push([ring(j, i), ring(j + 1, i + 1), ring(j + 1, i)]);
    }
    f.push([ring(stacks - 1, i), ring(stacks - 1, i + 1), top]);
  }
  return { v, f };
}

export function createMockMeshProvider() {
  return {
    descriptor: defineProvider({
      id: 'mock-creative',
      tier: 'creative',
      label: '自由造形（模擬）',
      output: 'mesh',
      accepts: { text: true, image: true },
      paid: false,
      costUsd: 0,
      available: true,
      mock: true,
      sendsDataOut: false,
    }),
    async generate({ prompt }) {
      // 実際の生成モデルと同じく、1 前後に正規化された無次元の大きさで返す（toGlb は 1/1000 にするので、先に 1000 倍しておく）。
      const unit = blobMesh(seedOf(prompt));
      const bytes = new Uint8Array(toGlb({ v: unit.v.map((p) => [p[0] * 1000, p[1] * 1000, p[2] * 1000]), f: unit.f }, { name: 'mock' }));
      return { bytes, model: MOCK_MESH_MODEL, license: null, note: MOCK_MESH_NOTE };
    },
  };
}
