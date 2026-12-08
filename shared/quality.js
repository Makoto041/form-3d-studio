// 品質レポート。「検査した項目」と「検査していない項目」を必ず分けて返す。
// ここでの OK は基本的な整合性の確認であり、印刷の成功を保証しない。
import { inspectMesh } from './geometry/inspect.js';
import { SHAPES } from './shapes/index.js';
import { MATERIALS } from './spec.js';

// 造形範囲は Bambu Lab 公式ブログ（2026-04-14 の X2D 発表記事）の値。メインノズル単独で 256 × 256 × 260 mm。
// 補助ノズルと 2 ノズル併用の共通域は 235.5 × 256 × 256 mm と狭い（2 色・2 素材で造形するときは設定で上書きする）。
// 公式スペックページ自体は取得できず未確認。寸法精度の公式値は見つかっていない。
export const DEFAULT_PRINTER = Object.freeze({ name: 'Bambu Lab X2D', build: [256, 256, 260], nozzle: 0.4 });

export const UNVERIFIED = Object.freeze([
  '自己交差（面同士のめり込み）',
  '厳密な実効最小肉厚（表示値は一次近似の推定）',
  'サポートの要否と造形姿勢',
  '反り・収縮・積層方向の強度',
  '水密性（水漏れしないこと）',
  'スライサー設定との適合と実機での造形',
]);

const fmt = (n, digits = 1) => Number(n.toFixed(digits));

export function qualityReport(spec, mesh, printer = DEFAULT_PRINTER) {
  const shape = SHAPES[spec.type];
  const material = MATERIALS[spec.material];
  const m = inspectMesh(mesh);
  const checks = [];
  const add = (id, level, label, detail) => checks.push({ id, level, label, detail });

  add('closed', m.closed ? 'ok' : 'error', '閉じたメッシュ',
    m.closed ? 'すべての辺が 2 面で共有され、面の向きも一貫しています。' : `不正な辺が ${m.invalidEdges} 本あります。`);
  add('degenerate', m.degenerate === 0 ? 'ok' : 'error', '退化面なし',
    m.degenerate === 0 ? '面積ゼロの三角形はありません。' : `面積ゼロの三角形が ${m.degenerate} 枚あります。`);
  add('volume', m.volume > 0 ? 'ok' : 'error', '体積が正',
    m.volume > 0 ? `材料体積は約 ${fmt(m.volume / 1000)} cm³ です。` : '体積が 0 以下です（面が裏返っている可能性）。');

  const fits = m.dimensions.every((d, i) => d <= printer.build[i] + 1e-6);
  add('build', fits ? 'ok' : 'error', '造形範囲に収まる',
    `外寸 ${m.dimensions.map((d) => fmt(d)).join(' × ')} mm / 造形範囲 ${printer.build.join(' × ')} mm（${printer.name}）`);

  const minLine = printer.nozzle * 2;
  const wall = spec.params.wall;
  add('wall', wall < minLine ? 'error' : wall < material.minWall ? 'warn' : 'ok', '設定肉厚',
    wall < minLine ? `肉厚 ${wall}mm はノズル ${printer.nozzle}mm の 2 周分に足りません。`
      : wall < material.minWall ? `肉厚 ${wall}mm は ${material.label} の目安 ${material.minWall}mm より薄めです。`
        : `肉厚 ${wall}mm（${material.label} の目安 ${material.minWall}mm 以上）`);

  const estWall = shape.estimateMinWall(spec.params);
  add('effective-wall', estWall < minLine ? 'error' : estWall < wall * 0.8 ? 'warn' : 'ok', '実効肉厚（推定）',
    `最も薄い箇所の推定は約 ${fmt(estWall, 2)}mm です` + (estWall < wall * 0.8 ? '。模様やねじれで壁が斜めになり、設定値より薄くなっています。' : '。') + '（一次近似）');

  const overhangCm2 = m.overhangArea / 100;
  add('overhang', overhangCm2 > 1 ? 'warn' : 'ok', 'オーバーハング（推定）',
    overhangCm2 > 1 ? `45° を超える下向き面が約 ${fmt(overhangCm2)} cm² あります（最大 ${fmt(m.maxOverhangDeg, 0)}°）。サポートが必要かもしれません。`
      : `下向き面の最大角は約 ${fmt(m.maxOverhangDeg, 0)}° です（底面を下にした姿勢）。`);

  const level = checks.some((c) => c.level === 'error') ? 'error' : checks.some((c) => c.level === 'warn') ? 'warn' : 'ok';
  return {
    level,
    exportable: m.valid && fits,
    // 旧形式の肉厚は設定値と一次近似（実測ではない）なので、書き出しを止めるのはメッシュの不正と造形範囲だけ。
    blocking: checks.filter((c) => c.level === 'error' && ['closed', 'degenerate', 'volume', 'build'].includes(c.id)).map((c) => c.label),
    checks,
    metrics: {
      dimensions: m.dimensions.map((d) => fmt(d)),
      volumeCm3: fmt(m.volume / 1000),
      weightG: fmt(m.volume / 1000 * material.density, 0),
      triangles: m.triangles,
      estimatedMinWall: fmt(estWall, 2),
    },
    unverified: [...UNVERIFIED],
    disclaimer: '基本検証であり、印刷の成功を保証しません。印刷前に Bambu Studio で確認してください。',
  };
}
