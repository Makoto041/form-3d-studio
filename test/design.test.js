// DESIGN.md の配色とコントラストを機械的に確かめる（見た目の良し悪しそのものは判定しない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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

test('配色は DESIGN.md の 6 色を使う', () => {
  assert.deepEqual(
    Object.fromEntries(['bg', 'stage', 'ink', 'ink-2', 'accent', 'line'].map((name) => [name, token(name)])),
    { bg: '#f6f4ef', stage: '#eae7df', ink: '#252722', 'ink-2': '#656860', accent: '#414c3e', line: '#dad8d0' },
  );
});

test('文字と背景のコントラストは WCAG AA（4.5:1）以上、形で見分ける線は 3:1 以上', () => {
  const pairs = [
    ['ink', 'bg', 7], ['ink', 'stage', 7], ['ink', 'field', 7],
    ['ink-2', 'bg', 4.5], ['ink-2', 'stage', 4.5], ['ink-2', 'field', 4.5],
    ['error', 'bg', 4.5], ['bg', 'ink', 7],
    ['line-strong', 'bg', 3],
  ];
  for (const [fg, bg, min] of pairs) {
    const ratio = contrast(token(fg), token(bg));
    assert.ok(ratio >= min, `${fg} on ${bg}: ${ratio.toFixed(2)} < ${min}`);
  }
  for (const name of ['accent', 'error']) {
    const ratio = contrast('#ffffff', token(name));
    assert.ok(ratio >= 4.5, `白 on ${name}: ${ratio.toFixed(2)}`);
  }
});

test('3D ステージの地色は CSS とビューアで一致する', () => {
  const viewer = fs.readFileSync(new URL('../web/js/viewer.js', import.meta.url), 'utf8');
  const m = /const BACKGROUND = \[(\d+) \/ 255, (\d+) \/ 255, (\d+) \/ 255\]/.exec(viewer);
  assert.ok(m, 'viewer.js の BACKGROUND が見つからない');
  const hex = '#' + m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, '0')).join('');
  assert.equal(hex, token('stage'));
});

test('既定の画面に常設のタブ・候補チップ・同格の保存/出力ボタンを置かない', () => {
  const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const studio = /<main class="studio"[\s\S]*?<\/main>/.exec(html)?.[0] ?? '';
  assert.ok(studio, '<main class="studio"> が無い');
  assert.equal(/role="tab"/.test(studio), false);
  assert.equal(/id="(save|export-stl|export-glb)"/.test(studio), false);
  assert.equal(/suggestions/.test(html), false);
  // 塗りのボタンは既定の画面には置かない（主操作は送信だけ）
  assert.equal(/class="primary/.test(studio), false);
});
