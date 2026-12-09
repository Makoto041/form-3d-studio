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

const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const mainJs = fs.readFileSync(new URL('../web/js/main.js', import.meta.url), 'utf8');
const viewerJs = fs.readFileSync(new URL('../web/js/viewer.js', import.meta.url), 'utf8');
/** CSS の 1 つの規則の中身（最初に一致したもの）。 */
const rule = (selector) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `${selector} の規則が styles.css に無い`);
  return css.slice(at, css.indexOf('}', at));
};

test('配色は DESIGN.md v3 のモノクロの色をそのまま使う', () => {
  assert.deepEqual(
    Object.fromEntries(['paper', 'surface', 'ink', 'muted', 'line', 'stage-a', 'stage-b', 'composer', 'on-dark'].map((name) => [name, token(name)])),
    { paper: '#ffffff', surface: '#f5f5f5', ink: '#171717', muted: '#666666', line: '#e5e5e5', 'stage-a': '#fafafa', 'stage-b': '#e5e5e5', composer: '#171717', 'on-dark': '#ffffff' },
  );
  // 廃止した色の名前（紫・エラーの赤・色みのある面）を残さない
  assert.equal(/--violet|--error|--tint/.test(css), false);
});

test('UI の色はすべて無彩色（白・黒・灰）。色を持つのは作品のデータだけ', () => {
  const gray = (r, g, b) => r === g && g === b;
  const sources = {
    'styles.css': css,
    'index.html': html,
    'manifest': fs.readFileSync(new URL('../web/manifest.webmanifest', import.meta.url), 'utf8'),
    'icon.svg': fs.readFileSync(new URL('../web/icons/icon.svg', import.meta.url), 'utf8'),
    'make-icons.js': fs.readFileSync(new URL('../scripts/make-icons.js', import.meta.url), 'utf8'),
    'main.js': mainJs,
  };
  for (const [name, text] of Object.entries(sources)) {
    for (const [hex] of text.matchAll(/#[0-9a-f]{6}\b/gi)) {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
      assert.ok(gray(r, g, b), `${name} に色みのある色がある: ${hex}`);
    }
    for (const m of text.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)) {
      assert.ok(gray(Number(m[1]), Number(m[2]), Number(m[3])), `${name} に色みのある色がある: ${m[0]})`);
    }
    assert.equal(/\bhsla?\(|\b(red|green|blue|purple|violet|orange|yellow|beige|pink|teal)\b\s*[;)]/i.test(text), false, `${name} に色名・hsl 指定がある`);
  }
  // ビューアの影・方眼・環境光も無彩色（モデルの色を照明で染めない）
  for (const name of ['SHADOW', 'GRID']) {
    const [, r, g, b] = new RegExp(`const ${name} = \\[([\\d.]+), ([\\d.]+), ([\\d.]+)\\]`).exec(viewerJs);
    assert.ok(r === g && g === b, `${name} が無彩色でない`);
  }
  assert.match(viewerJs, /vec3 ambient = mix\(vec3\([\d.]+\), vec3\([\d.]+\),/);
  assert.equal(JSON.parse(sources.manifest).theme_color, token('paper'));
  assert.match(html, new RegExp(`<meta name="theme-color" content="${token('paper')}">`));
});

test('グラデーションはキャンバスと奥行きの表現にだけ使う（部品ごとの飾りにしない）', () => {
  const uses = css.split('\n').filter((line) => /gradient\(/.test(line));
  // キャンバスの地 / 作品一覧の縮小表示の地（キャンバスと同じ） / 切れたメモの末尾を紙の色へ溶かす下地
  // / 横に流れる選択肢の列の右端を薄くする透明度のマスク（続きがあることを示す。色は使わない）
  for (const line of uses) assert.match(line, /^\s*background: radial-gradient\(ellipse|^\.thumb \{|^\s*background: linear-gradient\(to right, rgba\(255, 255, 255, 0\), var\(--paper\)|^\s*-webkit-mask-image: linear-gradient\(to right, #000 calc\(100% - 28px\), transparent\); mask-image: linear-gradient\(to right, #000 calc\(100% - 28px\), transparent\); \}$/, `グラデーションの用途が広がっている: ${line.trim()}`);
  assert.ok(uses.length <= 4);
});

test('状態は色だけに頼らず、文言・記号・線・太さ・形で見分ける', () => {
  // エラー・注意・未適用は、文言つきの札。エラーは塗り、注意と未適用は枠（形で重さを分ける）
  assert.match(mainJs, /error: \['エラー', 'badge solid'\], caution: \['注意', 'badge'\], unapplied: \['未適用', 'badge'\]/);
  assert.match(rule('.badge'), /box-shadow: inset 0 0 0 1\.5px var\(--ink\)/);
  assert.match(rule('.badge.solid'), /background: var\(--ink\)[^}]*box-shadow: none/);
  // 検証の印: OK = 細い灰の輪と ✓ / 注意 = 墨の輪と ! / 問題 = 墨の塗りと ×
  assert.match(mainJs, /LEVEL_MARK = \{ ok: '✓', warn: '!', error: '×' \}/);
  assert.match(rule('.mark.warn'), /inset 0 0 0 1\.5px var\(--ink\)/);
  assert.match(rule('.mark.error'), /background: var\(--ink\)/);
  // 選択中: タブは太字と下線、選択肢は太字と面、色見本は太字と二重の輪、素材は太字とチェック
  assert.match(rule('.section-tabs button[aria-selected="true"]'), /font-weight: 600/);
  assert.match(rule('.section-tabs button[aria-selected="true"]::after'), /height: 2px; background: var\(--ink\)/);
  assert.match(rule('.choices button[aria-pressed="true"]'), /font-weight: 600/);
  assert.match(rule('.swatch[aria-checked="true"]'), /font-weight: 600/);
  assert.match(rule('.swatch[aria-checked="true"] i'), /0 0 0 4\.5px var\(--ink\)/);
  assert.match(rule('.materials [aria-checked="true"] b'), /font-weight: 600/);
  // 使えない操作は文字を薄くするだけでなく、下線も外す・理由を文言で示す
  assert.match(rule('.link:disabled'), /text-decoration: none/);
  // フォーカスの輪は 1 種類（墨の 2px）。暗い入力欄は、明るい地との間にすき間を挟む
  assert.match(css, /:focus-visible \{ outline: 2px solid var\(--focus\); outline-offset: 2px; \}/);
  assert.match(rule('.composer:focus-within'), /outline: 2px solid var\(--focus\); outline-offset: 2px/);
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
    ['ink', 'paper', 7], ['ink', 'surface', 7], ['ink', 'stage-a', 7], ['ink', 'stage-b', 7],
    ['muted', 'paper', 4.5], ['muted', 'surface', 4.5],
    ['ink-soft', 'paper', 7], ['ink-soft', 'surface', 7], ['ink-soft', 'stage-b', 7],
    // キャンバス上の小さな文字は、グラデーションの最も濃い側でも読める色にする
    ['muted-stage', 'stage-a', 4.5], ['muted-stage', 'stage-b', 4.5],
    ['quiet-stage', 'stage-a', 4.5], ['quiet-stage', 'stage-b', 4.5],
    // 暗い入力欄: 入力した文字・プレースホルダー、明るい送信ボタンの上の矢印
    ['on-dark', 'composer', 7], ['on-dark-muted', 'composer', 4.5], ['ink', 'on-dark', 7], ['muted', 'on-dark', 4.5],
    ['on-dark', 'ink', 7],
    // 形として見分ける線（スライダーの軌道・下線）と、フォーカスの輪（明るい地・キャンバスの上）
    ['line-strong', 'paper', 3], ['line-strong', 'surface', 3],
    ['focus', 'paper', 3], ['focus', 'surface', 3], ['focus', 'stage-a', 3], ['focus', 'stage-b', 3],
  ];
  for (const [fg, bg, min] of pairs) {
    const ratio = contrast(token(fg), token(bg));
    assert.ok(ratio >= min, `${fg} on ${bg}: ${ratio.toFixed(2)} < ${min}`);
  }
});

test('キャンバスの地は CSS のグラデーションで、ビューアは背景を塗らず実メッシュだけを描く', () => {
  const viewer = viewerJs;
  assert.match(css, /\.stage \{[^}]*radial-gradient\([^)]*var\(--stage-a\)[^)]*var\(--stage-b\)/);
  assert.match(viewer, /alpha: true/);
  assert.match(viewer, /gl\.clearColor\(0, 0, 0, 0\)/);
  // 画像やレンダリング済みの絵でモデルを代用しない
  assert.equal(/drawImage|texImage2D|new Image\(/.test(viewer), false);
});

test('既定の画面に常設のタブ・候補チップ・同格の保存/出力ボタンを置かない', () => {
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

test('機能の名前は日本語を主にし、破壊的な確認に中身のない「OK」を使わない', () => {
  const screen = /<div class="app"[\s\S]*?<section class="details"/.exec(html)[0];
  for (const label of ['作品一覧', '>編集<', '制作メモ', '保存・書き出し']) assert.ok(screen.includes(label), `既定の画面に「${label}」が無い`);
  // シートの見出しは日本語（英字は小さな添え書きだけ）
  for (const id of ['output-title', 'notes-title', 'menu-title', 'collection-title']) {
    const [, text] = new RegExp(`id="${id}"[^>]*>([^<]+)<`).exec(html);
    assert.match(text, /[぀-ヿ一-鿿]/, `${id} が日本語でない: ${text}`);
  }
  // 確認の実行ボタンは、呼び出し側が必ず「何が起きるか」を渡す
  assert.match(html, /<button class="primary" id="confirm-ok" type="button"><\/button>/);
  assert.match(mainJs, /function confirmDialog\(text, okLabel\) \{/);
  const calls = [...mainJs.matchAll(/confirmDialog\((?:[^()]|\([^()]*\))*\)/g)].map((m) => m[0]).filter((call) => !call.startsWith('confirmDialog(text'));
  assert.ok(calls.length >= 2);
  for (const call of calls) assert.match(call, /, '[^']*(破棄する|削除する)'\)$/, `確認の文言が具体的でない: ${call}`);
  // 保存と書き出しは、シートの中で別の操作として分ける
  assert.match(html, /id="output-save-title">保存<small>/);
  assert.match(html, /id="output-export-title">書き出し<small>/);
});

test('寸法の数値入力: 範囲・刻み・数値でない入力を、理由つきで弾く（黙って丸めない）', async () => {
  const { parseEntry, rangeText } = await import('../web/js/numeric.js');
  const wall = { key: 'wall', label: '肉厚', min: 1.6, max: 5, step: 0.2, unit: 'mm' };
  const diameter = { key: 'diameter', label: '外径', min: 60, max: 240, step: 1, unit: 'mm' };
  assert.deepEqual(parseEntry('152', diameter), { ok: true, value: 152 });
  assert.deepEqual(parseEntry(' 152 mm ', diameter), { ok: true, value: 152 });
  assert.deepEqual(parseEntry('１５２', diameter), { ok: true, value: 152 }); // 全角の数字
  assert.deepEqual(parseEntry('2,4', wall), { ok: true, value: 2.4 }); // 小数点にコンマを使うキーボード
  assert.deepEqual(parseEntry('2.4', wall), { ok: true, value: 2.4 });
  assert.deepEqual(parseEntry('1.6', wall), { ok: true, value: 1.6 });
  assert.deepEqual(parseEntry('5', wall), { ok: true, value: 5 });
  assert.equal(rangeText(wall), '1.6〜5 mm、0.2 mm 刻み');
  for (const [text, field, reason] of [
    ['999', diameter, /60〜240 mm.*999 mm は範囲外.*元の値に戻しました/],
    ['59', diameter, /範囲外/],
    ['152.5', diameter, /1 mm 刻み.*152\.5 mm は指定できない.*近い値は 15[23] mm/],
    ['2.5', wall, /0\.2 mm 刻み.*近い値は 2\.[46] mm/],
    ['', wall, /数値で入力/], ['abc', wall, /数値で入力/], ['1e3', diameter, /数値で入力/], ['12-3', diameter, /数値で入力/],
  ]) {
    const result = parseEntry(text, field);
    assert.equal(result.ok, false, `「${text}」が通った`);
    assert.match(result.reason, reason);
  }
});

test('変更点は設計の前後の差分から作り、項目・変更前・変更後・単位を持つ', async () => {
  const { changeText, describeChanges } = await import('../web/js/changes.js');
  const before = defaultSpec('planter');
  const after = { ...before, color: COLORS[1].hex, params: { ...before.params, diameter: before.params.diameter - 20, wall: before.params.wall === 3 ? 3.2 : 3 } };
  const changes = describeChanges(before, after);
  assert.deepEqual(changes.map((change) => change.label), ['外径', '肉厚', '色']);
  assert.deepEqual(changes[0], { label: '外径', from: String(before.params.diameter), to: String(before.params.diameter - 20), unit: 'mm' });
  assert.equal(changeText(changes[0]), `外径 ${before.params.diameter} → ${before.params.diameter - 20} mm`);
  assert.equal(changes[2].from, COLORS[0].label);
  assert.deepEqual(describeChanges(before, structuredClone(before)), []);
  // 形の種類が変わったときは、種類の変化と、できあがりの主な寸法（変更前は無い）
  const tray = describeChanges(before, defaultSpec('tray'));
  assert.equal(tray[0].label, '形');
  assert.ok(tray.length > 2 && tray.slice(1).filter((change) => change.label !== '名前').every((change) => change.from === undefined));
  assert.match(changeText(tray[1]), /^\S+ \d+ mm$/);
});
