// 決定論的モック: 自然言語の指示をルールベースで DesignSpec へ変換する。
// 乱数・時刻・外部通信を使わないので、同じ入力からは必ず同じ結果が得られる。
// 実 API アダプタと同じ「現在の仕様 + 指示 → 新しい仕様 + 返答」の契約を満たす。
import { SHAPES, getShape } from './shapes/index.js';
import { COLORS, MATERIAL_IDS, MATERIALS, defaultSpec, normalizeSpec, describeSpec, snap } from './spec.js';

const TYPE_WORDS = [
  // 「鉢の受け皿」は受け皿なので、受け皿を先に判定する。
  ['saucer', /受け皿|受皿|ソーサー|水受け|saucer/],
  // 「ストレート」に含まれる「トレー」を拾わない。
  ['tray', /(?<!ス)トレー(?!ト)|トレイ|小物入れ|ペン皿|tray/],
  ['planter', /鉢カバー|プランター|植木鉢|鉢|ポット|planter|pot/],
];

// 寸法語 → パラメータ。形状ごとに意味が変わるものは関数で解決する。
const DIMENSION_WORDS = [
  // 一致した語句は順に消費するので、「模様の深さ」「内径」のような具体的な語を先に置く。
  [/内径/, () => 'inner'],
  [/模様の深さ|凹凸の深さ|凹凸/, (t) => (t === 'planter' ? 'depth' : null)],
  [/底厚|底の厚さ|底の厚み/, () => 'base'],
  [/角の丸み|角丸|コーナー/, (t) => (t === 'tray' ? 'corner' : null)],
  [/壁の開き|縁の開き|開き|傾き|勾配/, (t) => (t === 'tray' ? 'draft' : t === 'saucer' ? 'flare' : null)],
  [/外径|直径|径/, (t) => (t === 'tray' ? 'width+depth' : 'diameter')],
  [/横幅|幅|横/, (t) => (t === 'tray' ? 'width' : 'diameter')],
  [/奥行き?|縦/, (t) => (t === 'tray' ? 'depth' : null)],
  [/高さ|深さ/, () => 'height'],
  [/肉厚|厚み|壁の厚さ|壁厚/, () => 'wall'],
  [/リブ数?|溝の数|溝/, (t) => (t === 'planter' ? 'ribs' : null)],
  [/ねじれ|ひねり|ツイスト/, (t) => (t === 'planter' ? 'twist' : null)],
  [/絞り|すぼまり/, (t) => (t === 'planter' ? 'taper' : null)],
];

const UP = '大きく|大きめ|広く|高く|長く|厚く|太く|深く|強く|増や|ふや|プラス|上げ|アップ';
const DOWN = '小さく|小さめ|狭く|低く|短く|薄く|細く|浅く|弱く|減ら|へら|マイナス|下げ|ダウン';
const NUMBER = '(-?\\d+(?:\\.\\d+)?)\\s*(mm|cm|ミリ|センチ|度|°|本|個|%|％)?';

// 数値なしの「もう少し高く」などに使う相対変化。対象は形状ごとに決める。
const ADJECTIVES = [
  [/大きく|大きめ/, +1, (t) => (t === 'tray' ? ['width', 'depth', 'height'] : ['diameter', 'height'])],
  [/小さく|小さめ/, -1, (t) => (t === 'tray' ? ['width', 'depth', 'height'] : ['diameter', 'height'])],
  [/高く|深く/, +1, () => ['height']],
  [/低く|浅く/, -1, () => ['height']],
  [/広く|太く/, +1, (t) => (t === 'tray' ? ['width', 'depth'] : ['diameter'])],
  [/狭く|細く/, -1, (t) => (t === 'tray' ? ['width', 'depth'] : ['diameter'])],
  [/厚く|丈夫|頑丈/, +1, () => ['wall']],
  [/薄く|軽く/, -1, () => ['wall']],
];

function clean(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function toMm(value, unit) {
  return unit === 'cm' || unit === 'センチ' ? value * 10 : value;
}

function amount(text) {
  if (/かなり|大幅|ずっと|もっともっと/.test(text)) return 0.4;
  if (/少し|ちょっと|やや|若干|気持ち/.test(text)) return 0.1;
  return 0.2;
}

/**
 * @param {string} prompt 利用者の指示
 * @param {object|null} current 現在の仕様（新規なら null）
 * @returns {{reply: string, spec: object, notes: string[], changed: boolean}}
 */
export function interpret(prompt, current = null) {
  const text = clean(prompt);
  const notes = [];
  const base = current ? structuredClone(current) : defaultSpec('planter');

  // 1. 形状の種類
  let type = base.type;
  for (const [candidate, pattern] of TYPE_WORDS) {
    if (pattern.test(text)) { type = candidate; break; }
  }
  const created = !current || type !== base.type;
  const spec = created ? { ...defaultSpec(type), material: base.material, color: base.color } : base;
  const shape = getShape(type);
  const fieldOf = (key) => shape.fields.find((f) => f.key === key);
  const p = spec.params;
  const before = { ...p };
  const touched = new Set();
  let materialChanged = false;
  let colorChanged = false;

  const asked = new Map(); // 数値で名指しされた値（刻みに合わせて丸めたことを伝えるため）
  const same = []; // 指定されたが、すでにその値だった色・素材
  const set = (key, value, explicit = false) => {
    if (!fieldOf(key) || !Number.isFinite(value)) return;
    p[key] = value;
    touched.add(key);
    if (explicit) asked.set(key, value); else asked.delete(key);
  };
  const targets = (target) => (target === 'width+depth' ? ['width', 'depth'] : [target]);

  // 解釈済みの語句は rest から取り除き、後段のルールが同じ語句を二重に解釈しないようにする。
  let rest = text;
  const consume = (re) => { rest = rest.replace(re, ' '); };

  // 2. 「直径15cmの鉢が入る」→ 内寸から外径を逆算（ゆとり 4mm）
  const fitsRe = new RegExp(`(?:直径|径)?\\s*${NUMBER}\\s*の?(?:鉢|ポット|プランター)(?:が|を)(?:入|収)`);
  const fits = fitsRe.exec(rest);
  if (fits && type !== 'tray') {
    const pot = toMm(Number(fits[1]), fits[2]);
    const extra = type === 'planter' ? p.wall + p.depth : p.wall;
    set('diameter', pot + 4 + 2 * extra);
    notes.push(`内側に約 ${pot}mm の鉢が入るよう、外径を逆算しました（ゆとり 4mm）。`);
    consume(fitsRe);
  }

  // 2b. 鉢カバーに合わせた受け皿（鉢カバーの底より一回り大きくする）
  if (current && current.type === 'planter' && type === 'saucer' && /合う|合わせ|この|用の|ぴったり|下に/.test(rest)) {
    const foot = current.params.diameter * (1 - current.params.taper / 100);
    set('diameter', foot + 16 + 2 * p.wall);
    notes.push(`鉢カバーの底（約 ${Math.round(foot)}mm）より一回り大きい外径にしました。`);
  }

  // 3. 寸法語 + 数値（絶対指定 / 相対指定）
  for (const [word, resolve] of DIMENSION_WORDS) {
    const target = resolve(type);
    const re = new RegExp(`(?:${word.source})\\s*(?:を|は|が|:|=)?\\s*(?:約)?\\s*${NUMBER}\\s*(?:ほど|くらい|ぐらい|だけ)?\\s*(${UP}|${DOWN})?`, 'g');
    for (const m of [...rest.matchAll(re)]) {
      if (!target) continue;
      const value = toMm(Number(m[1]), m[2]);
      const direction = m[3] ? (new RegExp(UP).test(m[3]) ? 1 : -1) : 0;
      if (target === 'inner') {
        if (type !== 'tray' && !direction) set('diameter', value + 2 * (type === 'planter' ? p.wall + p.depth : p.wall));
        continue;
      }
      for (const key of targets(target)) {
        if (direction) set(key, (touched.has(key) ? p[key] : before[key]) + direction * value);
        else set(key, value, true);
      }
    }
    consume(re);
  }

  // 4. 「120×80」「120x80x30」形式（トレーは 幅×奥行×高さ、円形は 外径×高さ）
  const dimsRe = /(\d+(?:\.\d+)?)\s*(mm|cm)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm)?(?:\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm)?)?/;
  const dims = dimsRe.exec(rest);
  if (dims) {
    const unit = dims[6] || dims[4] || dims[2];
    const values = [dims[1], dims[3], dims[5]].filter((x) => x !== undefined).map((x) => toMm(Number(x), unit));
    const keys = type === 'tray' ? ['width', 'depth', 'height'] : ['diameter', 'height'];
    values.slice(0, keys.length).forEach((value, i) => { if (!touched.has(keys[i])) set(keys[i], value, true); });
    consume(dimsRe);
  }

  // 5. 数値のない形容詞（「もう少し高く」）
  const ratio = amount(rest);
  if (type === 'planter') {
    const pattern = /(?:模様|リブ|溝|凹凸)(?:を|は|が)?\s*(?:もっと|もう少し|少し|かなり)?\s*(深く|浅く|強く|弱く)/;
    const m = pattern.exec(rest);
    if (m && !touched.has('depth')) {
      const direction = /深く|強く/.test(m[1]) ? 1 : -1;
      set('depth', Math.max(before.depth, 1) * (1 + direction * Math.max(ratio, 0.25)));
      if (!before.ribs && direction > 0) set('ribs', 30);
      consume(pattern);
    }
  }
  for (const [pattern, direction, resolve] of ADJECTIVES) {
    if (!pattern.test(rest)) continue;
    for (const key of resolve(type)) {
      if (touched.has(key) || !fieldOf(key)) continue;
      set(key, before[key] * (1 + direction * ratio));
    }
  }

  // 6. スタイル語
  if (type === 'planter') {
    if (/シンプル|無地|プレーン|つるつる|模様なし|リブなし|plain/.test(text)) { set('ribs', 0); set('depth', 0); set('twist', 0); }
    else if (/スパイラル|らせん|螺旋|spiral/.test(text)) {
      if (!touched.has('ribs') && !before.ribs) set('ribs', 30);
      if (!touched.has('depth') && !before.depth) set('depth', 3);
      if (!touched.has('twist')) set('twist', Math.abs(before.twist) >= 10 ? before.twist : 24);
    } else if (/フルート|ストレート|縦縞|縦じま|まっすぐ|flute/.test(text)) {
      if (!touched.has('ribs') && !before.ribs) set('ribs', 30);
      if (!touched.has('depth') && !before.depth) set('depth', 4);
      set('twist', 0);
    }
    if (!touched.has('twist') && /ねじれ|ひねり/.test(text)) {
      if (/強く|きつく/.test(text)) set('twist', (before.twist || 20) * 1.5);
      else if (/弱く|ゆるく/.test(text)) set('twist', before.twist * 0.5);
      else if (/逆|反対/.test(text)) set('twist', -before.twist);
      else if (/なし|無し|なく/.test(text)) set('twist', 0);
    }
  }
  if (type === 'tray') {
    if (/正方形|真四角/.test(text)) set('depth', p.width);
    if (!touched.has('corner')) {
      if (/角ば|シャープ|カクカク/.test(text)) set('corner', 2);
      else if (/丸く|丸み|やわらか/.test(text)) set('corner', Math.max(before.corner * 1.5, 24));
    }
  }

  // 7. 素材・色
  for (const id of MATERIAL_IDS) {
    if (!new RegExp(`(^|[^a-z])${id.toLowerCase()}([^a-z]|$)`).test(text)) continue;
    if (spec.material === id) same.push(`素材 ${MATERIALS[id].label}`);
    else { spec.material = id; materialChanged = true; }
  }
  if (!materialChanged && /屋外|ベランダ|庭|外に置/.test(text) && spec.material === 'PLA') {
    notes.push('屋外で使う場合は PETG か ASA が向いています（素材タブで変更できます）。');
  }
  for (const color of COLORS) {
    if (!color.words.some((w) => text.includes(w.toLowerCase()))) continue;
    if (spec.color === color.hex) { same.push(`色 ${color.label}`); continue; }
    spec.color = color.hex;
    colorChanged = true;
    break;
  }

  // 8. 範囲への丸めと整合性チェック
  if (created) spec.name = shape.label;
  let normalized = normalizeSpec(spec);
  if (!normalized.ok) {
    // 範囲内でも組み合わせで成立しない場合（例: 内側が狭すぎる）は、現在の形を維持する。
    const reason = normalized.errors.map((e) => e.message).join(' ');
    const fallback = current || defaultSpec(type);
    return { reply: `その寸法の組み合わせでは形が成立しません。${reason}`, spec: fallback, notes: [], changed: false };
  }
  notes.unshift(...normalized.notes);
  const result = normalized.spec;
  // 範囲内の値を刻みに合わせて丸めたときも、黙って変えずに伝える（範囲外の調整は normalizeSpec が伝える）。
  for (const [key, value] of asked) {
    const field = fieldOf(key);
    const to = result.params[key];
    if (value >= field.min && value <= field.max && Math.abs(to - value) > 1e-9) {
      notes.push(`${field.label}は ${field.step}${field.unit} 刻みのため、${value}${field.unit} は ${to}${field.unit} として扱いました。`);
    }
  }

  // 9. 返答
  const changes = [];
  for (const field of shape.fields) {
    const from = created ? null : snap(before[field.key], field);
    const to = result.params[field.key];
    if (!created && from !== to) changes.push(`${field.label} ${from}${field.unit} → ${to}${field.unit}`);
  }
  if (materialChanged) changes.push(`素材 → ${MATERIALS[result.material].label}`);
  if (colorChanged) changes.push(`色 → ${COLORS.find((c) => c.hex === result.color).label}`);

  let reply;
  let changed = true;
  if (created) {
    reply = `${describeSpec(result)}を作成しました。`;
    if (materialChanged || colorChanged) reply += ` ${changes.join('、')}。`;
  } else if (changes.length) {
    reply = `変更しました: ${changes.join('、')}。`;
  } else {
    changed = false;
    // 読み取れたが、すでにその値だった指示。「結び付けられなかった」とは言わない。
    // 範囲外の値を頼まれ、範囲に丸めた結果が現在値のままだった項目は、「すでにその値」ではなく上限・下限のままだと伝える。
    const pinned = [];
    for (const [key, value] of asked) {
      const field = fieldOf(key);
      if (value >= field.min && value <= field.max) continue;
      if (snap(before[key], field) !== result.params[key]) continue;
      pinned.push(`${field.label}は${value > field.max ? '上限' : '下限'}の ${result.params[key]}${field.unit} のままです（${field.min}〜${field.max}${field.unit}）。`);
      const adjusted = `${field.label}は ${field.min}〜${field.max}${field.unit} の範囲のため`;
      for (let i = notes.length - 1; i >= 0; i--) if (notes[i].startsWith(adjusted)) notes.splice(i, 1);
    }
    const already = [...shape.fields.filter((field) => touched.has(field.key) && !pinned.some((t) => t.startsWith(`${field.label}は`))).map((field) => `${field.label} ${result.params[field.key]}${field.unit}`), ...same];
    if (pinned.length) reply = `${pinned.join('')}形は変えていません。${already.length ? `（すでにその値: ${already.join('、')}）` : ''}`;
    else if (already.length) reply = `すでにその値です（${already.join('、')}）。形は変えていません。`;
    // 形の指示ではない頼みごと（保存・書き出し・取り消し・名前）には、その操作のある場所を示す。
    else if (/保存|書き出|ダウンロード|stl|glb|取り消|元に戻|やり直|名前/.test(text)) reply = 'AI への指示で変えられるのは、形・寸法・色・素材です。保存と書き出しは「保存・書き出し」、取り消し・やり直しと名前の変更は右上のメニューから行えます。';
    else reply = '指示を寸法や形に結び付けられませんでした。「高さを 150mm に」「もう少し太く」「受け皿を作って」「色をセージに」のように指示してください。';
  }
  if (notes.length) reply += '\n' + notes.join('\n');
  return { reply, spec: result, notes, changed };
}
