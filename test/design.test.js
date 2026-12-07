// DESIGN.md の配色とコントラストを機械的に確かめる（見た目の良し悪しそのものは判定しない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { COLORS, defaultSpec } from '../shared/spec.js';

const css = fs.readFileSync(new URL('../web/styles.css', import.meta.url), 'utf8');
const token = (name) => {
  const m = new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(css);
  assert.ok(m, `--${name} が styles.css に無い`);
  return m[1].toLowerCase();
};

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('配色は DESIGN.md v2 の色を使い、緑を基調にしない', () => {
  assert.deepEqual(
    Object.fromEntries(['paper', 'ink', 'muted', 'violet', 'stage-a', 'stage-b', 'composer'].map((name) => [name, token(name)])),
    { paper: '#faf9f6', ink: '#20211f', muted: '#6e7069', violet: '#7173ff', 'stage-a': '#f6f5f0', 'stage-b': '#deded6', composer: '#252623' },
  );
  // 旧版の緑（#414c3e）と、旧版の地色を残さない
  assert.equal(/#414c3e|#f6f4ef|#eae7df/i.test(css), false);
  // 紫はロゴの点とフォーカスの輪にだけ使う（面や文字の色にしない）
  const uses = css.split('\n').filter((line) => line.includes('var(--violet)'));
  assert.ok(uses.length > 0);
  for (const line of uses) assert.match(line, /outline:|\.wordmark i/, `紫の用途が広がっている: ${line.trim()}`);
});

test('既定のモデルの色は中間調の無彩色に近い（参照画像のつや消しの石色。緑やベージュに寄せない）', () => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(defaultSpec('planter').color.slice(i, i + 2), 16));
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 24, `彩度が高い: ${defaultSpec('planter').color}`);
  assert.ok(r > 150 && r < 210, `明るさが中間調でない: ${defaultSpec('planter').color}`);
  assert.equal(COLORS[0].hex, defaultSpec('planter').color); // 色の一覧の先頭が既定
  // 無彩色として選ぶ色（チャコール・グレー）に緑みを持たせない
  for (const id of ['charcoal', 'gray']) {
    const hex = COLORS.find((color) => color.id === id).hex;
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    assert.ok(Math.max(...channels) - Math.min(...channels) <= 6, `${id} に色みがある: ${hex}`);
  }
});

test('文字と背景のコントラストは WCAG AA（4.5:1）以上、形で見分ける線とフォーカスの輪は 3:1 以上', () => {
  const pairs = [
    ['ink', 'paper', 7], ['ink', 'stage-a', 7], ['ink', 'stage-b', 7], ['ink', 'tint', 7],
    ['muted', 'paper', 4.5],
    // キャンバス上の小さな文字は、グラデーションの最も濃い側でも読める色にする
    ['muted-stage', 'stage-a', 4.5], ['muted-stage', 'stage-b', 4.5],
    ['quiet-stage', 'stage-a', 4.5], ['quiet-stage', 'stage-b', 4.5],
    ['error', 'paper', 4.5],
    // 暗い入力欄: 入力した文字・プレースホルダー、明るい送信ボタンの上の矢印
    ['on-dark', 'composer', 7], ['on-dark-muted', 'composer', 4.5], ['ink', 'on-dark', 7], ['muted', 'on-dark', 4.5],
    ['on-dark', 'ink', 7],
    ['line-strong', 'paper', 3], ['violet', 'paper', 3], ['violet', 'composer', 3],
  ];
  for (const [fg, bg, min] of pairs) {
    const ratio = contrast(token(fg), token(bg));
    assert.ok(ratio >= min, `${fg} on ${bg}: ${ratio.toFixed(2)} < ${min}`);
  }
  const ratio = contrast('#ffffff', token('error'));
  assert.ok(ratio >= 4.5, `白 on error: ${ratio.toFixed(2)}`);
});

test('キャンバスの地は CSS のグラデーションで、ビューアは背景を塗らず実メッシュだけを描く', () => {
  const viewer = fs.readFileSync(new URL('../web/js/viewer.js', import.meta.url), 'utf8');
  assert.match(css, /\.stage \{[^}]*radial-gradient\([^)]*var\(--stage-a\)[^)]*var\(--stage-b\)/);
  assert.match(viewer, /alpha: true/);
  assert.match(viewer, /gl\.clearColor\(0, 0, 0, 0\)/);
  // 画像やレンダリング済みの絵でモデルを代用しない
  assert.equal(/drawImage|texImage2D|new Image\(/.test(viewer), false);
});

test('既定の画面に常設のタブ・候補チップ・同格の保存/出力ボタンを置かない', () => {
  const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const screen = /<div class="app"[\s\S]*?<section class="details"/.exec(html)?.[0] ?? '';
  assert.ok(screen, '既定の画面（.app の詳細シートより前）が見つからない');
  assert.equal(/role="tab"/.test(screen), false);
  assert.equal(/id="(save|export-stl|export-glb)"/.test(screen), false);
  assert.equal(/suggestions/.test(html), false);
  // 塗りのボタンは既定の画面には置かない（主操作は入力欄の送信だけ）
  assert.equal(/class="primary/.test(screen), false);
  // 参照用の画像を画面に埋め込まない（3D は常に実メッシュ）
  assert.equal(/<img|design-reference/.test(html), false);
});
