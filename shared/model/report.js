// 設計モデル（version 2）の品質レポート。各項目に根拠の種類を付ける:
//   measured  … 出力するメッシュそのものを測った値（実測）
//   estimated … 仮定を置いて計算した値（推定）
// 測っていない事柄は unverified に列挙する。OK は印刷の成功を保証しない。
import { inspectMesh } from '../geometry/inspect.js';
import { MATERIALS } from '../spec.js';
import { buildModel, placedMesh, plateMesh } from './build.js';

const fmt = (n, digits = 1) => Number(n.toFixed(digits));
const FILAMENT_AREA = Math.PI * (1.75 / 2) ** 2; // mm²（直径 1.75mm）

export const MODEL_UNVERIFIED = Object.freeze([
  '自己交差の独立した検査（曲面は星形断面の積層、加工はカーネルの演算結果のため、構成上は起きない想定）',
  'サポートの要否と造形姿勢の最適化',
  '反り・収縮・積層方向の強度',
  '水密性（水漏れしないこと）',
  'スライサー設定との適合と実機での造形',
]);
const FIT_UNVERIFIED = '嵌合の実寸（プリンター・素材・スライサー補正による寸法誤差）';

/** 点の集まりの凸包（反時計回り）。接地面の外周に使う。 */
function convexHull(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return sorted;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length >= 2 && cross(out.at(-2), out.at(-1), p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/**
 * 接地面と重心（底面を下にした姿勢）。
 * 安定は、重心の真下が接地面の外周（凸包）の内側にあるかで見る。外接矩形で見ると、
 * 足元が丸い・細い形で角のぶんだけ甘くなり、実際には倒れる形を「安定」と判定してしまう。
 */
export function inspectPlacement(mesh) {
  let minZ = Infinity;
  for (const p of mesh.v) if (p[2] < minZ) minZ = p[2];
  const bed = minZ + 1e-6;
  let contactArea = 0;
  const lo = [Infinity, Infinity];
  const hi = [-Infinity, -Infinity];
  const touching = new Set();
  let volume = 0;
  const moment = [0, 0, 0];
  for (const [a, b, c] of mesh.f) {
    const A = mesh.v[a]; const B = mesh.v[b]; const C = mesh.v[c];
    const signed = (A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0])) / 6;
    volume += signed;
    for (let i = 0; i < 3; i++) moment[i] += signed * (A[i] + B[i] + C[i]) / 4;
    if (A[2] <= bed && B[2] <= bed && C[2] <= bed) {
      contactArea += Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])) / 2;
      touching.add(a).add(b).add(c);
      for (const p of [A, B, C]) for (let i = 0; i < 2; i++) { if (p[i] < lo[i]) lo[i] = p[i]; if (p[i] > hi[i]) hi[i] = p[i]; }
    }
  }
  const centre = moment.map((m) => m / volume);
  // 重心の真下から、接地面の外周（凸包）の各辺までの距離。すべての辺の内側にあれば安定で、最小の値が余裕。
  const hull = convexHull([...touching].map((index) => [mesh.v[index][0], mesh.v[index][1]]));
  let margin = hull.length >= 3 ? Infinity : -Infinity;
  for (let i = 0; i < hull.length && hull.length >= 3; i++) {
    const p = hull[i];
    const q = hull[(i + 1) % hull.length];
    const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (length < 1e-9) continue;
    const inward = ((q[0] - p[0]) * (centre[1] - p[1]) - (q[1] - p[1]) * (centre[0] - p[0])) / length;
    if (inward < margin) margin = inward;
  }
  const balanced = margin > 0 && Number.isFinite(margin);
  return { contactArea, centre, contact: { min: lo, max: hi }, balanced, margin: balanced ? margin : 0, outside: balanced ? 0 : Number.isFinite(margin) ? -margin : null };
}

/**
 * @param {object} model 検証済みの設計モデル
 * @param {{name: string, build: number[], nozzle: number}} printer
 * @param {object} [built] buildModel(model, {quality: 'export', measure: true}) の結果（省略時はここで作る）
 */
export function modelReport(model, printer, built = buildModel(model, { quality: 'export', measure: true })) {
  const material = MATERIALS[model.material];
  const checks = [];
  const add = (id, level, basis, label, detail) => checks.push({ id, level, basis, label, detail });
  const many = built.parts.length > 1;
  const named = (part, text) => (many ? `${part.label}: ${text}` : text);
  const parts = built.parts.map((part) => ({ part, design: model.parts.find((p) => p.id === part.id), mesh: inspectMesh(part.mesh), placement: inspectPlacement(part.mesh) }));

  const open = parts.filter((p) => !p.mesh.closed);
  add('closed', open.length ? 'error' : 'ok', 'measured', '閉じたメッシュ', open.length
    ? open.map((p) => named(p.part, `不正な辺が ${p.mesh.invalidEdges} 本あります。`)).join(' ')
    : 'すべての辺が 2 面で共有され、面の向きも一貫しています。');
  const degenerate = parts.reduce((sum, p) => sum + p.mesh.degenerate, 0);
  add('degenerate', degenerate ? 'error' : 'ok', 'measured', '退化面なし', degenerate ? `面積ゼロの三角形が ${degenerate} 枚あります。` : '面積ゼロの三角形はありません。');
  const volume = parts.reduce((sum, p) => sum + p.mesh.volume, 0);
  add('volume', parts.every((p) => p.mesh.volume > 0) ? 'ok' : 'error', 'measured', '体積が正',
    parts.every((p) => p.mesh.volume > 0) ? `材料体積は ${parts.map((p) => named(p.part, `${fmt(p.mesh.volume / 1000)} cm³`)).join('、')} です。` : '体積が 0 以下の部品があります（面が裏返っている可能性）。');

  const split = parts.filter((p) => p.part.metrics && p.part.metrics.components !== 1);
  add('solid', split.length ? 'error' : 'ok', 'measured', '部品ごとにひとつながり', split.length
    ? split.map((p) => named(p.part, `${p.part.metrics.components} 個に分かれています（離れた破片、または壁の中に閉じ込められた空洞）。`)).join(' ')
    : many ? `${parts.length} 部品それぞれが 1 つの立体です（別々に造形します）。` : '離れた破片のない 1 つの立体です。');

  const fitsOne = (dims) => dims.every((d, i) => d <= printer.build[i] + 1e-6);
  const tooBig = parts.filter((p) => !fitsOne(p.mesh.dimensions));
  const plate = many ? inspectMesh(plateMesh(built)).dimensions : parts[0].mesh.dimensions;
  const together = fitsOne(plate);
  add('build', tooBig.length ? 'error' : together ? 'ok' : 'warn', 'measured', '造形範囲に収まる', tooBig.length
    ? `${tooBig.map((p) => named(p.part, `外寸 ${p.mesh.dimensions.map((d) => fmt(d)).join(' × ')} mm`)).join('、')} が造形範囲 ${printer.build.join(' × ')} mm（${printer.name}）を超えています。`
    : `${parts.map((p) => named(p.part, `外寸 ${p.mesh.dimensions.map((d) => fmt(d)).join(' × ')} mm`)).join('、')} / 造形範囲 ${printer.build.join(' × ')} mm（${printer.name}）`
      + (together ? '' : '。並べると 1 枚のプレートには収まらないため、部品ごとに分けて造形してください。'));

  // 肉厚の判定（標本の実測値）:
  //   ノズル 1 本分に満たない … 壁として造形されない（スライサーが省く）ので「問題」。書き出しを止める
  //   2 周分に満たない / 素材の目安・設定値より薄い … 「注意」。書き出せる
  const minLine = printer.nozzle * 2;
  const walls = parts.filter((p) => p.part.metrics?.wall.min != null);
  if (walls.length) {
    const thinnest = walls.reduce((best, p) => (p.part.metrics.wall.min < best.part.metrics.wall.min ? p : best));
    const min = thinnest.part.metrics.wall.min;
    const nominal = Math.min(thinnest.design.form.wall, thinnest.design.form.base, thinnest.design.features.dividers?.thickness ?? Infinity);
    const samples = walls.reduce((sum, p) => sum + p.part.metrics.wall.samples, 0);
    add('wall', min < printer.nozzle ? 'error' : min < minLine || min < material.minWall || min < nominal * 0.8 ? 'warn' : 'ok', 'measured', '最小肉厚（標本）',
      `${samples.toLocaleString('ja-JP')} か所で向かい合う面までの距離を測り、最も薄い箇所は ${fmt(min, 2)}mm`
      + (many ? `（${thinnest.part.label}、高さ ${fmt(thinnest.part.metrics.wall.at[2], 0)}mm 付近）` : `（高さ ${fmt(thinnest.part.metrics.wall.at[2], 0)}mm 付近）`)
      + (min < printer.nozzle ? `。ノズル ${printer.nozzle}mm の 1 本分に足りず、この部分は壁として造形されません。`
        : min < minLine ? `。ノズル ${printer.nozzle}mm の 2 周分（${minLine}mm）に足りず、割れやすい・穴があく恐れがあります。`
        : min < material.minWall ? `。${material.label} の目安 ${material.minWall}mm より薄めです。`
          : min < nominal * 0.8 ? `。設定値 ${nominal}mm より薄くなっています（模様や傾きで壁が斜めになるため）。` : '。')
      + '標本調査のため、測っていない箇所がより薄い可能性は残ります（ほぼ平行に向かい合う面だけを測り、くさび状に薄くなる角は対象外）。');
  }

  const coarse = parts.filter((p) => p.part.coarse);
  if (coarse.length) {
    add('resolution', 'warn', 'measured', '分割の細かさ',
      `${many ? `${coarse.map((p) => p.part.label).join('・')}は、` : ''}三角形の数の上限に達したため、模様とひねりの細部を粗くして書き出します。模様の数かひねりを減らすと、細部まで再現されます。`);
  }

  const overhang = parts.reduce((sum, p) => sum + p.mesh.overhangArea, 0) / 100;
  const steepest = Math.max(...parts.map((p) => p.mesh.maxOverhangDeg));
  add('overhang', overhang > 1 ? 'warn' : 'ok', 'measured', 'オーバーハング', overhang > 1
    ? `垂直から 45° を超えて張り出す下向きの面が約 ${fmt(overhang)} cm² あります（最大 ${fmt(steepest, 0)}°）。サポートが必要かもしれません。`
    : `下向きの面の張り出しは最大 ${fmt(steepest, 0)}° です（底面を下にした姿勢）。`);

  const tippy = parts.filter((p) => !p.placement.balanced || p.placement.margin < 5);
  add('bed', tippy.length ? 'warn' : 'ok', 'estimated', '接地と安定', parts.map((p) => named(p.part,
    `接地面 ${fmt(p.placement.contactArea / 100)} cm²、`
    + (p.placement.balanced ? `重心は接地面の外周から ${fmt(p.placement.margin, 0)}mm 内側`
      : p.placement.outside === null ? '接地面が点か線で、支えになりません' : `重心が接地面の外周より ${fmt(p.placement.outside, 0)}mm 外にあります`))).join('、')
    + (tippy.some((p) => !p.placement.balanced) ? '。支えなしでは倒れます。' : tippy.length ? '。重心が接地面の端に近く、造形中や使用時に倒れやすい可能性があります。' : '。') + '（中身が空の状態での計算）');

  for (const fit of built.fits) {
    const a = parts.find((p) => p.part.id === fit.part).part.label;
    const b = parts.find((p) => p.part.id === fit.to).part.label;
    const clear = fit.gap === null ? null : fit.gap >= fit.gapSearch - 1e-6 ? `${fmt(fit.gapSearch, 1)}mm 以上` : `${fmt(fit.gap, 2)}mm`;
    const bad = fit.interference > 0.5 || (fit.gap !== null && fit.gap < fit.requested - 0.15);
    add(`fit-${fit.part}`, bad ? 'error' : 'ok', 'measured', `${b}と${a}のすき間`,
      fit.interference > 0.5 ? `組み合わせた姿勢で約 ${fmt(fit.interference / 1000, 2)} cm³ 重なっています。`
        : `組み合わせた姿勢で重なりはなく、側面どうしの最短距離は ${clear ?? '測定不能'}（指定 ${fit.requested}mm）。`
          + (bad ? '指定より狭くなっています。すき間の指定を広げるか、本体のひねり・角ばりを小さくしてください。' : ''));
  }

  const level = checks.some((c) => c.level === 'error') ? 'error' : checks.some((c) => c.level === 'warn') ? 'warn' : 'ok';
  // 書き出せるかどうかの規則は 1 つ: 「問題」（error）の項目が 1 つでもあれば書き出さない。
  // 画面（書き出しボタン）とサーバー（/model.stl など）は、どちらもこの exportable だけを見る。
  const blocking = checks.filter((c) => c.level === 'error').map((c) => c.label);
  const valid = parts.every((p) => p.mesh.valid) && !split.length;
  const first = parts[0];
  const all = many ? inspectMesh(mergeForDisplay(built)).dimensions : first.mesh.dimensions;
  const weight = volume / 1000 * material.density;
  return {
    level,
    exportable: valid && blocking.length === 0,
    blocking,
    checks,
    metrics: {
      dimensions: all.map((d) => fmt(d)),
      volumeCm3: fmt(volume / 1000),
      weightG: fmt(weight, 0),
      filamentM: fmt(volume / FILAMENT_AREA / 1000, 1),
      triangles: parts.reduce((sum, p) => sum + p.mesh.triangles, 0),
      minWall: walls.length ? fmt(Math.min(...walls.map((p) => p.part.metrics.wall.min)), 2) : null,
      parts: parts.map((p) => ({ id: p.part.id, label: p.part.label, dimensions: p.mesh.dimensions.map((d) => fmt(d)), volumeCm3: fmt(p.mesh.volume / 1000), triangles: p.mesh.triangles })),
    },
    estimates: [`重さ ${fmt(weight, 0)}g・フィラメント約 ${fmt(volume / FILAMENT_AREA / 1000, 1)}m は、立体を中まで詰めて造形した場合の上限です（${material.label}、密度 ${material.density} g/cm³、直径 1.75mm）。実際は壁の周回数とインフィルで減ります。`],
    unverified: built.fits.length ? [...MODEL_UNVERIFIED.slice(0, 4), FIT_UNVERIFIED, MODEL_UNVERIFIED[4]] : [...MODEL_UNVERIFIED],
    disclaimer: (blocking.length ? `「問題」の項目（${blocking.join('・')}）が解消するまで、書き出しを止めています。` : '')
      + '基本検証であり、印刷の成功を保証しません。印刷前に Bambu Studio で確認してください。',
  };
}

function mergeForDisplay(built) {
  const v = [];
  for (const part of built.parts) for (const p of placedMesh(part, 'assembled').v) v.push(p);
  return { v, f: [] };
}
