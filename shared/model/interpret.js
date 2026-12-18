// 決定論的モック（設計モデル version 2 用）: 自然言語の指示をルールでプランへ変換する。
// 実 API と同じ「設計意図 + 出発点 + 変更操作」を返すので、適用・検証・返答の組み立ては実 API と共通。
// 乱数・時刻・通信を使わない。ここにない言い回しは理解できないので、その場合は正直にそう返す。
import { COLORS, MATERIAL_IDS } from '../spec.js';
import { kindOf } from './describe.js';
import { SURFACE_PRESETS } from './edit.js';
import { FEATURES, FORM_FIELDS, PROFILE_MAX_POINTS, defaultPart } from './schema.js';
import { profileCurve } from './shape.js';
import { upgradeSpec } from './upgrade.js';

const NUMBER = '(-?\\d+(?:\\.\\d+)?)\\s*(mm|cm|ミリ|センチ|度|°|本|個|つ|%|％|パーセント|倍)?';
// 寸法の名前（倍率や百分率が「全体」ではなく、その寸法だけを指すことの判定に使う）。
const DIMENSION_WORD = '(?:幅|奥行き?|高さ|直径|外径|径|肉厚|壁厚|底厚|厚さ|厚み|深さ|数|本数|ねじれ|ひねり|傾き|面取り|すき間|隙間|クリアランス|ゆとり)';
// 文節の区切り。数字にはさまれた「.」「,」は小数点・桁区切りなので、そこでは切らない（12.5cm を 12 と 5cm に分けない）。
const CLAUSE_BREAK = /[、。]|[,.](?!\d)|(?<!\d)[,.]/;
const UP = '大きく|大きめ|広く|高く|長く|厚く|太く|深く|強く|増や|ふや|プラス|上げ|アップ';
const DOWN = '小さく|小さめ|狭く|低く|短く|薄く|細く|浅く|弱く|減ら|へら|マイナス|下げ|ダウン';

const OBJECTS = [
  ['pot-set', /鉢セット|鉢と受け皿|受け皿付き|受け皿つき/],
  ['vase', /花瓶|一輪挿し|フラワーベース|vase/],
  ['organizer', /収納|オーガナイザー|ペン立て|ペンスタンド|小物入れ|organizer/],
  ['tray', /(?<!ス)トレー(?!ト)|トレイ|ペン皿|tray/],
  // 蓋なしの箱。機器に沿わせる外装（スマホケースなど）は下の UNSUPPORTED_OBJECTS で断る。
  ['case', /ケース|ボックス|(?<![a-z])(?:case|box)(?![a-z])/],
  ['pot', /植木鉢/],
  ['planter', /鉢カバー|プランター|planter/],
];
const FAMILY = { planter: 'vessel', pot: 'vessel', 'pot-set': 'vessel', vase: 'vase', tray: 'tray', organizer: 'organizer', case: 'case' };
const CREATE = /作って|作成|つくって|作りたい|ほしい|欲しい|デザインして|新しく|新規/;

const PATTERNS = [
  ['none', /模様なし|模様をなく|模様を消|リブなし|無地|プレーン|つるつる|シンプルに/],
  ['flutes', /フルート|縦溝|溝彫り/],
  ['fins', /フィン|建築的|アーキテク/],
  ['waves', /波模様|波形|ウェーブ|さざ波|波打/],
  ['facets', /ファセット|多角形|ローポリ|カット面/],
  ['diamond', /ダイヤ|キルト|菱形|ひし形/],
  ['ribs', /スパイラル|らせん|螺旋|リブ|畝/],
];

// できないことを、できるかのように扱わないための一覧。
const UNSUPPORTED = [
  [/文字|ロゴ|刻印|エンボス|名前を入れ/, '文字やロゴの刻印'],
  [/蓋|ふた|フタ/, '蓋'],
  [/ねじ山|スクリュー|ネジ式/, 'ねじ山'],
  [/透かし|パンチング|穴あき模様|メッシュ状/, '側面の透かし模様'],
  [/脚を|足を|脚付き|猫脚/, '脚'],
  [/輪の取っ手|リング状の取っ手|マグカップ|持ち手を輪/, '輪になった取っ手（縁の切り欠きのみ対応）'],
  [/写真|画像から|スキャン/, '画像からの形状の再現（参考画像は実 AI の接続後に対応）'],
];

// 器の語彙（断面 × 輪郭 × 模様 × 加工）では作れない物。近い原型で代用して黙って別の物を作らないよう、新しく作る指示は断る
// （いまの設計への指示に含まれるときは、未対応の項目として返し、ほかの変更だけを適用する）。
export const UNSUPPORTED_OBJECTS = [
  [/(?<!ペン)スタンド|(?<![a-z])stand(?![a-z])|立てかけ|立て掛け/, 'スタンド（板と支えからなる形）'],
  [/(?:スマホ|スマートフォン|携帯|iphone|タブレット|端末)の?(?:ケース|カバー)/, '機器に沿わせるケース（スマホケースなど）'],
];

// 内寸の指定。幅・奥行き・高さ（深さ）の数値を、外寸ではなく内側の寸法として読む。
// 内寸は「中に入れる物が通る寸法」なので、模様の溝のぶんも差し引く（旧形式の「内径」と同じ考え方）。外寸と同時に書かれたときは読み替えない。
const INNER = /内寸|内径|内のり|内法|内側の寸法/;
const OUTER = /外寸|外径/;

// 加工の名前がついた寸法の行き先。[加工, 呼び名, [[寸法の言葉, 項目, 表示名, 単位]]]
const FEATURE_DIMENSIONS = [
  ['drain', '排水穴|水抜き穴|水抜き|底穴|穴', [[/^(?:直径|径|大きさ)$/, 'diameter', '直径', 'mm'], [/^(?:数|本数)$/, 'count', '数', 'count']]],
  ['grips', '持ち手|取っ手|取手|ハンドル|切り欠き', [[/^(?:幅|長さ|大きさ)$/, 'width', '幅', 'mm'], [/^深さ$/, 'depth', '深さ', 'mm']]],
  ['dividers', '仕切り?|区切り', [[/^(?:厚さ|厚み|肉厚|壁厚)$/, 'thickness', '厚さ', 'mm'], [/^高さ$/, 'height', '高さ', 'ratio']]],
];
// 形として持っていない部位。寸法を指定されても、本体の寸法としては扱わない（「脚の高さを 5mm」で本体が 5mm になってはいけない）。
const UNKNOWN_TARGETS = '脚|足元|足|蓋|ふた|フタ|縁|ふち|フチ|リム|台座|口元|首|取り付け穴|ネジ穴|ねじ穴';

const clean = (text) => String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const toMm = (value, unit) => (unit === 'cm' || unit === 'センチ' ? value * 10 : value);
const amountOf = (text) => (/かなり|大幅|ずっと|大胆/.test(text) ? 2 : /少し|ちょっと|やや|若干|わずか|気持ち/.test(text) ? 0.5 : 1);
const round = (x, digits = 2) => Number(x.toFixed(digits));

/**
 * @param {string} prompt
 * @param {object|null} current 現在の設計（version 1 / 2 / なし）
 * @param {object} archetypes id → 原型モデル（samples.js の ARCHETYPES。循環 import を避けるため引数で受ける）
 * @returns {{plan: object, unsupported: string[]}}
 */
export function planFromPrompt(prompt, current, archetypes) {
  const text = clean(prompt);
  const changes = [];
  const assumptions = [];
  const summary = [];
  const unsupported = UNSUPPORTED.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);
  const refusedObject = UNSUPPORTED_OBJECTS.find(([pattern]) => pattern.test(text))?.[1] ?? null;

  // 1. 新しく作るか、いまの形を変えるか
  const existing = current ? upgradeSpec(current) : null;
  const named = OBJECTS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
  let start = 'current';
  if (!existing) start = named ?? 'planter';
  else if (named && FAMILY[named] !== FAMILY[kindOf(existing)]) start = named;
  else if (named && CREATE.test(text)) start = named;
  if (refusedObject) {
    // 作れない物を新しく作る指示（いまの設計が無い、または別の物を作り直す指示）は、何も変えずに断る。
    if (start !== 'current' || (!named && CREATE.test(text))) {
      return { plan: { start: 'current', changes: [], intent: { summary: '', assumptions: [] } }, unsupported: [...unsupported, refusedObject], refused: refusedObject };
    }
    unsupported.push(refusedObject);
  }
  const model = start === 'current' ? existing : structuredClone(archetypes[start]);
  if (start !== 'current') summary.push(`${model.name}を新しく作る`);
  const main = model.parts.find((part) => !part.fit) ?? model.parts[0];
  const saucer = () => model.parts.find((part) => part.role === 'saucer') ?? null;
  const set = (path, value) => { changes.push({ op: 'set', path, value }); };
  const touched = () => new Set(changes.filter((c) => c.op === 'set').map((c) => c.path));

  // 2. 「6 号」: 号数 × 3cm が鉢の直径。幅は輪郭と模様が決まってから（下の 5b）口の寸法に合わせて決める。
  const go = /(\d+(?:\.\d+)?)\s*号/.exec(text);
  const sized = go ? { pot: Number(go[1]) * 30, width: { op: 'set', path: `${main.id}.form.width`, value: 0 }, depth: { op: 'set', path: `${main.id}.form.depth`, value: 0 } } : null;
  if (sized) {
    const cover = kindOf(model) === 'planter';
    changes.push(sized.width, sized.depth);
    set(`${main.id}.form.height`, Math.round(sized.pot * (cover ? 0.95 : 0.9)));
    summary.push(`${go[1]} 号の大きさ`);
  }

  // 3. 質感の言葉。形で表せるぶんだけを反映し、表せないことは前提に書く。
  let profile = main.profile; // この指示を反映した後の輪郭
  if (/陶器|セラミック|磁器|焼き物|高級感|上品|エレガント/.test(text) && main.form.height > 60) {
    profile = [{ at: 0, scale: 0.78 }, { at: 0.4, scale: 0.97 }, { at: 0.8, scale: 1 }, { at: 1, scale: 0.95 }];
    changes.push({ op: 'profile', part: main.id, points: profile });
    set(`${main.id}.form.inner`, 'smooth');
    set(`${main.id}.form.chamfer`, Math.min(2, main.form.base - 0.5));
    assumptions.push('陶器らしさは、ゆるく膨らんで口元をわずかに絞る輪郭と、なめらかな内側で表しました（釉薬の質感や光沢は形では表せません）。');
    summary.push('陶器のような輪郭');
  }

  // 4. 輪郭: 「上部を絞る」「下部を膨らませる」
  const points = main.profile.map((point) => ({ ...point }));
  let profileEdited = false;
  const curve = profileCurve(main.profile);
  const ensure = (at) => {
    let found = points.find((point) => Math.abs(point.at - at) <= 0.12 && point.at !== 0 && point.at !== 1);
    if (!found && points.length < PROFILE_MAX_POINTS) {
      found = { at, scale: round(curve(at)) };
      points.push(found);
      points.sort((a, b) => a.at - b.at);
    }
    return found ?? points.reduce((best, point) => (Math.abs(point.at - at) < Math.abs(best.at - at) ? point : best));
  };
  for (const clause of text.split(CLAUSE_BREAK)) {
    const narrow = /絞|すぼ|細く|狭く|くびれ/.test(clause);
    const widen = /膨ら|ふくら|太く|広げ|広く|開い|張ら/.test(clause);
    if (narrow === widen) continue;
    const delta = (narrow ? -0.12 : 0.12) * amountOf(clause);
    let label = null;
    if (/上部|上の方|上側|口元|口を|首|ネック/.test(clause)) {
      if (points.length === 2) ensure(0.65); // 肩の点を足して、絞りが上のほうだけに効くようにする
      points.at(-1).scale = round(points.at(-1).scale + delta);
      label = '上部';
    } else if (/下部|下の方|下側|胴|腰/.test(clause)) {
      const point = ensure(0.3);
      point.scale = round(point.scale + delta);
      label = '下部';
    } else if (/中央|真ん中|中ほど|中間/.test(clause)) {
      const point = ensure(0.5);
      point.scale = round(point.scale + delta);
      label = '中央';
    } else if (/足元|底のほう|根元|裾/.test(clause)) {
      points[0].scale = round(points[0].scale + delta);
      label = '足元';
    }
    if (label) { profileEdited = true; summary.push(`${label}を${narrow ? '絞る' : '膨らませる'}`); }
  }
  const widest = (list) => Math.max(...list.map((point) => point.scale));
  if (profileEdited) {
    changes.push({ op: 'profile', part: main.id, points });
    profile = points;
    // 輪郭は相対値で、最も太い位置が幅・奥行きになる。最も太い位置が変わるときは、触れていない高さの太さが
    // 変わらないよう、幅・奥行きを同じ比率で合わせる（変更点として表示される）。
    const ratio = widest(points) / widest(main.profile);
    if (!sized && Math.abs(ratio - 1) > 1e-6) {
      set(`${main.id}.form.width`, Math.round(main.form.width * ratio));
      set(`${main.id}.form.depth`, Math.round(main.form.depth * ratio));
      assumptions.push('幅・奥行きは最も太い位置の寸法です。指示していない高さの太さを保つため、輪郭に合わせて幅・奥行きも変えました。');
    }
  }

  // 5. 模様
  const smoothRibs = /(リブ|溝|模様|筋|ライン).*(滑らか|なめらか|曲線|カーブ|流れ)/.test(text);
  const pattern = smoothRibs ? 'ribs' : PATTERNS.find(([, re]) => re.test(text))?.[0] ?? null;
  if (pattern && pattern !== main.surface.kind) { set(`${main.id}.surface.kind`, pattern); summary.push(pattern === 'none' ? '模様をなくす' : `模様を${pattern}に`); }
  const preset = pattern && pattern !== 'none' && main.surface.kind === 'none' ? SURFACE_PRESETS[pattern] : main.surface;
  if (smoothRibs && /曲線|カーブ|流れ/.test(text) && Math.abs(preset.twist) < 10) {
    set(`${main.id}.surface.twist`, 24);
    assumptions.push('「曲線」は、リブの断面をなめらかにし、ゆるくひねる（24°）形と解釈しました。');
  } else if (/スパイラル|らせん|螺旋/.test(text) && Math.abs(preset.twist) < 10) set(`${main.id}.surface.twist`, 45);
  if (/まっすぐ|ストレート|ひねりなし|ねじれなし/.test(text)) { set(`${main.id}.surface.twist`, 0); set(`${main.id}.form.twist`, 0); }

  // 5b. 号数からの寸法: 口（輪郭の上端）の外径を決め、最も太い位置の幅に直す。
  if (sized) {
    const cover = kindOf(model) === 'planter';
    const carved = (pattern ?? main.surface.kind) === 'none' ? 0 : preset.depth;
    // 鉢カバーは、中の鉢が口から入るよう、左右 4mm ずつのゆとり・肉厚・模様の深さを足す。鉢そのものは口の直径を号数に合わせる。
    const mouth = cover ? sized.pot + 8 + 2 * (main.form.wall + carved) : sized.pot;
    const width = Math.ceil(mouth * widest(profile) / profile.at(-1).scale);
    sized.width.value = sized.depth.value = width;
    assumptions.push(cover
      ? `${go[1]} 号鉢を直径約 ${sized.pot}mm とみなし、口から入るよう口の外径を約 ${Math.round(mouth)}mm（最も太い位置で ${width}mm）、高さを ${Math.round(sized.pot * 0.95)}mm にしました（鉢の実寸は製品で異なります）。`
      : `${go[1]} 号を口の直径約 ${sized.pot}mm とみなしました${width > mouth ? `（最も太い位置で ${width}mm）` : ''}。`);
  }

  // 6. かたちの性格
  if (/非対称|アシンメトリ|左右で違/.test(text)) {
    if (main.form.organic < 0.12) set(`${main.id}.form.organic`, 0.14);
    if (main.form.leanX === 0) set(`${main.id}.form.leanX`, Math.round(main.form.height * 0.06));
    summary.push('左右非対称に');
  }
  if (/有機|オーガニック|自然な|ゆらぎ|いびつ|石のよう|小石/.test(text)) {
    if (!touched().has(`${main.id}.form.organic`)) set(`${main.id}.form.organic`, round(Math.min(0.3, Math.max(main.form.organic + 0.06, 0.16))));
    summary.push('有機的な断面に');
  }
  if (/内側.*(なめらか|滑らか|つるつる)/.test(text)) set(`${main.id}.form.inner`, 'smooth');
  if (/角ば|四角く|スクエア|箱形|箱型/.test(text)) { const s = round(Math.min(1, main.form.squareness + 0.3)); set(`${main.id}.form.squareness`, s); set(`${main.id}.form.squarenessTop`, s); }
  else if (/丸く|円形|楕円/.test(text) && main.form.squareness > 0) { const s = round(Math.max(0, main.form.squareness - 0.3)); set(`${main.id}.form.squareness`, s); set(`${main.id}.form.squarenessTop`, s); }

  // 7. 加工と部品
  const off = /なくし|無くし|なしに|外し|消し|取り除|削除|やめ|不要|いらない/;
  const clauseWith = (re) => text.split(CLAUSE_BREAK).find((clause) => re.test(clause)) ?? null;
  const feature = (kind, clause, label) => {
    const enabled = !off.test(clause);
    if (enabled === Boolean(main.features[kind])) return enabled;
    changes.push({ op: 'feature', part: main.id, kind, enabled });
    summary.push(`${label}を${enabled ? '追加' : '削除'}`);
    return enabled;
  };
  const dividers = clauseWith(/仕切|区切|分割/);
  if (dividers && feature('dividers', dividers, '仕切り')) {
    const grid = /(\d+)\s*[x×*]\s*(\d+)/.exec(dividers);
    const count = /(\d+)\s*(?:つ|個|列|分割|区画|マス|部屋)/.exec(dividers);
    if (grid) { set(`${main.id}.features.dividers.columns`, Number(grid[1])); set(`${main.id}.features.dividers.rows`, Number(grid[2])); }
    else if (count) set(`${main.id}.features.dividers.columns`, Number(count[1]));
    else if (!main.features.dividers) assumptions.push(`仕切りは ${FEATURES.dividers.defaults.columns} 列 × ${FEATURES.dividers.defaults.rows} 行で入れました。「4 つに仕切って」「3×2 に」のように変えられます。`);
  }
  const drain = clauseWith(/排水|水抜き|底穴|底に穴/);
  if (drain && feature('drain', drain, '排水穴')) {
    const count = /(\d+)\s*(?:つ|個|か所|箇所)/.exec(drain);
    if (count) set(`${main.id}.features.drain.count`, Number(count[1]));
  }
  const grips = clauseWith(/持ち手|取っ手|取手|ハンドル/);
  if (grips && feature('grips', grips, '持ち手') && !main.features.grips) assumptions.push('持ち手は、左右の縁の U 字の切り欠きで作りました（輪になった取っ手には未対応です）。');
  const dish = clauseWith(/受け皿|ソーサー|水受け/);
  if (dish) {
    const enabled = !off.test(dish);
    if (enabled !== Boolean(saucer())) {
      changes.push({ op: 'part', role: 'saucer', enabled });
      summary.push(enabled ? '受け皿を別部品として追加' : '受け皿を削除');
      if (enabled) {
        assumptions.push('受け皿は本体の足元の輪郭から作り、すき間 1.5mm で別々に造形する部品にしました。');
        if (!main.features.drain && !drain) assumptions.push('本体に排水穴はありません（指示がなかったため変えていません）。必要なら「排水穴を追加」と指示してください。');
      }
    }
    const gap = new RegExp(`(?:すき間|隙間|クリアランス|ゆとり)\\s*(?:を|は)?\\s*${NUMBER}`).exec(text);
    if (gap && enabled) set('saucer.fit.clearance', gap[2] === '倍' ? round((saucer()?.fit.clearance ?? 1.5) * Number(gap[1])) : toMm(Number(gap[1]), gap[2]));
  }

  // 8. 大きさ（全体）
  let rest = text;
  const scaleRe = new RegExp(`(?:サイズ|大きさ|全体|スケール)?\\s*(?:を|は)?\\s*(\\d+(?:\\.\\d+)?)\\s*(%|％|パーセント|割)\\s*(?:ほど|くらい|だけ)?\\s*(${UP}|${DOWN}|縮小|拡大)`);
  const scaled = scaleRe.exec(rest);
  // 寸法の名前の直後の百分率は、その寸法だけの指定（下の 9 で扱う）。語彙は倍率と同じ DIMENSION_WORD を使う（「仕切りの厚さを 20% 厚く」を全体の拡大にしない）。
  const dimensionBefore = scaled && new RegExp(`${DIMENSION_WORD}\\s*(?:を|は|が)?\\s*(?:約)?\\s*$`).test(rest.slice(0, scaled.index));
  if (scaled && !dimensionBefore) {
    const ratio = Number(scaled[1]) * (scaled[2] === '割' ? 0.1 : 0.01);
    const down = new RegExp(`${DOWN}|縮小`).test(scaled[3]);
    changes.push({ op: 'scale', factor: round(down ? 1 - ratio : 1 + ratio, 3) });
    summary.push(`全体を ${Math.round(ratio * 100)}% ${down ? '小さく' : '大きく'}`);
    assumptions.push('大きさの変更では、幅・奥行き・高さ・模様の深さなどを同じ比率で変え、肉厚・底厚・すき間は造形のために元の値のままにしました。');
    rest = rest.replace(scaleRe, ' ');
  } else if (/半分/.test(rest) && /サイズ|大きさ|全体/.test(rest)) { changes.push({ op: 'scale', factor: 0.5 }); summary.push('全体を半分に'); }
  else {
    // 「高さを 1.2 倍に」のように寸法の名前が前にある倍率は、その寸法だけの指定（下の 9 で扱う）。全体の拡大にはしない。
    const times = new RegExp(`(?<!${DIMENSION_WORD}\\s*(?:を|は|が|:|=)?\\s*(?:約)?\\s*)(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*倍`).exec(rest);
    if (times) { changes.push({ op: 'scale', factor: Number(times[1]) }); summary.push(`全体を ${times[1]} 倍に`); rest = rest.replace(times[0], ' '); }
    else if (/一回り/.test(rest)) { const down = /小さ/.test(rest); changes.push({ op: 'scale', factor: down ? 0.9 : 1.1 }); summary.push(`一回り${down ? '小さく' : '大きく'}`); rest = rest.replace(/一回り\s*(小さく|大きく)?/, ' '); }
  }

  // 9. 寸法（数値つき）。受け皿の話をしている節は受け皿へ。
  rest = rest.replace(new RegExp(`(${DIMENSION_WORD}\\s*(?:を|は|が)?\\s*)半分`, 'g'), '$10.5倍'); // 「高さを半分に」
  const patterned = (pattern ?? main.surface.kind) !== 'none';
  const WORDS = [
    [/穴の?(?:直径|大きさ|径)/, () => (main.features.drain || drain ? [`${main.id}.features.drain.diameter`] : [])],
    [/(?:模様|リブ|溝|凹凸|フィン|波)の?深さ/, (p) => [`${p}.surface.depth`]],
    [/(?:リブ|溝|フィン|波|面)の?数|本数/, (p) => [`${p}.surface.count`]],
    [/底厚|底の厚さ|底の厚み/, (p) => [`${p}.form.base`]],
    [/肉厚|壁の厚さ|壁厚|厚み/, (p) => [`${p}.form.wall`]],
    [/面取り/, (p) => [`${p}.form.chamfer`]],
    [/外径|直径|径/, (p) => [`${p}.form.width`, `${p}.form.depth`]],
    [/横幅|幅/, (p) => [`${p}.form.width`]],
    [/奥行き?/, (p) => [`${p}.form.depth`]],
    [/高さ|深さ/, (p) => [`${p}.form.height`]],
    [/ねじれ|ひねり|ツイスト/, (p) => [patterned ? `${p}.surface.twist` : `${p}.form.twist`]],
    [/傾き|傾斜/, (p) => [`${p}.form.leanX`]],
  ];
  // 受け皿は、この指示の中で追加・削除されることがある。寸法の対象と基準値は「この指示を反映した後」の部品から決める
  // （追加前の一覧だけを見ると、「受け皿を追加、受け皿の高さを 20mm に」が本体の高さを変えてしまう）。
  const partChange = changes.findLast((change) => change.op === 'part' && change.role === 'saucer');
  const saucerAfter = partChange ? (partChange.enabled ? saucer() ?? defaultPart('saucer') : null) : saucer();
  const partAt = (id) => (saucerAfter && id === saucerAfter.id ? saucerAfter : model.parts.find((part) => part.id === id));
  const valueAt = (path) => path.split('.').slice(1).reduce((value, key) => value?.[key], partAt(path.split('.')[0]));
  const inner = INNER.test(text) && !OUTER.test(text);
  const innerSets = []; // 内寸として受けた幅・奥行き・高さの set（肉厚・底厚・模様が決まった後で外寸に直す）
  for (const clause of rest.split(CLAUSE_BREAK)) {
    const aboutSaucer = /受け皿|ソーサー/.test(clause);
    // 受け皿が無い（この指示で削除する）のに「受け皿の高さ」などと指定された節は、本体へ回さずに適用しない。
    if (aboutSaucer && !saucerAfter && /(?:受け皿|ソーサー)の/.test(clause)) {
      assumptions.push('受け皿が無いため、受け皿への寸法の指定は適用していません。');
      continue;
    }
    const target = aboutSaucer && saucerAfter ? saucerAfter.id : main.id;
    let remaining = clause;
    // 加工の名前がついた寸法（「持ち手の幅」「仕切りの厚さ」）は、その加工の項目へ。対応する項目が無ければ、
    // 本体の寸法としては扱わずに、指定できる項目を伝える（「持ち手の幅を 40mm」で本体の幅が 40mm になってはいけない）。
    const unknown = new RegExp(`(${UNKNOWN_TARGETS})の\\s*(${DIMENSION_WORD}|長さ|大きさ)\\s*(?:を|は|が|:|=)?\\s*(?:約)?\\s*${NUMBER}\\s*(?:ほど|くらい|ぐらい|だけ)?\\s*(?:${UP}|${DOWN})?`);
    for (let m = unknown.exec(remaining); m; m = unknown.exec(remaining)) {
      remaining = remaining.replace(unknown, ' ');
      assumptions.push(`「${m[1]}」は寸法を指定できる部位ではないため、${m[1]}の${m[2]}の指定は適用していません。本体の寸法は変えていません。`);
    }
    for (const [kind, names, fields] of FEATURE_DIMENSIONS) {
      const re = new RegExp(`(?:${names})の?\\s*(${DIMENSION_WORD}|長さ|大きさ)\\s*(?:を|は|が|:|=)?\\s*(?:約)?\\s*${NUMBER}\\s*(?:ほど|くらい|ぐらい|だけ)?\\s*(${UP}|${DOWN})?`);
      for (let m = re.exec(remaining); m; m = re.exec(remaining)) {
        remaining = remaining.replace(re, ' ');
        const label = FEATURES[kind].label;
        const state = changes.findLast((change) => change.op === 'feature' && change.kind === kind);
        const present = state ? state.enabled : Boolean(main.features[kind]);
        const field = fields.find(([words]) => words.test(m[1]));
        const allowed = fields.map(([, , name]) => name).join('・');
        if (!present) { assumptions.push(`${label}が無いため、${label}への寸法の指定は適用していません。`); continue; }
        if (!field) { assumptions.push(`${label}の「${m[1]}」は指定できません（指定できるのは ${allowed}）。本体の寸法は変えていません。`); continue; }
        const [, key, name, unit] = field;
        const path = `${main.id}.features.${kind}.${key}`;
        const before = main.features[kind]?.[key] ?? FEATURES[kind].defaults[key];
        const amount = Number(m[2]);
        const percent = /%|％|パーセント/.test(m[3] ?? '');
        const direction = m[4] ? (new RegExp(UP).test(m[4]) ? 1 : -1) : 0;
        if (unit === 'ratio') {
          // 割合で持つ項目（仕切りの高さ = 内側の深さに対する割合）。mm では受けない（深さが変わると意味が変わるため）。
          if (!percent && m[3] !== '倍') { assumptions.push(`${label}の${name}は、内側の深さに対する割合（30〜100%）で指定します。mm での指定は適用していません。`); continue; }
          set(path, round(m[3] === '倍' ? before * amount : direction ? before * (1 + direction * amount / 100) : amount / 100));
          continue;
        }
        const value = m[3] === '倍' ? before * amount : percent ? before * (1 + (direction || 1) * amount / 100) : direction ? before + direction * toMm(amount, m[3]) : toMm(amount, m[3]);
        set(path, unit === 'count' ? Math.round(value) : round(value));
      }
    }
    for (const [word, resolve] of WORDS) {
      const re = new RegExp(`(?:${word.source})\\s*(?:を|は|が|:|=)?\\s*(?:約)?\\s*${NUMBER}\\s*(?:ほど|くらい|ぐらい|だけ)?\\s*(${UP}|${DOWN})?`);
      const m = re.exec(remaining);
      if (!m) continue;
      remaining = remaining.replace(re, ' ');
      const percent = /%|％|パーセント/.test(m[2] ?? '');
      const direction = m[3] ? (new RegExp(UP).test(m[3]) ? 1 : -1) : 0;
      for (const path of resolve(target)) {
        const before = valueAt(path);
        if (typeof before !== 'number') continue;
        const value = m[2] === '倍' ? before * Number(m[1])
          : percent ? before * (1 + (direction || 1) * Number(m[1]) / 100) : direction ? before + direction * toMm(Number(m[1]), m[2]) : toMm(Number(m[1]), m[2]);
        set(path, round(value));
        // 内寸の数値（絶対値）だけを読み替える。差分（「10mm 大きく」）は内外で同じ量、割合・倍率は外寸に掛ける。
        const key = path.split('.').at(-1);
        if (inner && target === main.id && path === `${main.id}.form.${key}` && ['width', 'depth', 'height'].includes(key) && !percent && m[2] !== '倍' && !direction) {
          innerSets.push({ change: changes.at(-1), key });
        }
      }
    }
    // 数値のない形容詞（「もう少し高く」）
    const step = 0.2 * amountOf(remaining);
    const nudge = (paths, direction) => { for (const path of paths) if (!touched().has(path) && typeof valueAt(path) === 'number') set(path, round(valueAt(path) * (1 + direction * step))); };
    if (/(?:模様|リブ|溝|凹凸).*(深く|強く)/.test(remaining)) nudge([`${target}.surface.depth`], 1);
    else if (/(?:模様|リブ|溝|凹凸).*(浅く|弱く)/.test(remaining)) nudge([`${target}.surface.depth`], -1);
    else if (!profileEdited || !/絞|膨ら|ふくら|くびれ/.test(remaining)) {
      if (/高く|深く/.test(remaining)) nudge([`${target}.form.height`], 1);
      if (/低く|浅く/.test(remaining)) nudge([`${target}.form.height`], -1);
      if (/厚く|丈夫|頑丈/.test(remaining)) nudge([`${target}.form.wall`], 1);
      if (/薄く/.test(remaining)) nudge([`${target}.form.wall`], -1);
      if (!/上部|下部|口元|胴|首|中央|足元/.test(remaining)) {
        if (/太く|幅広|広く/.test(remaining)) nudge([`${target}.form.width`, `${target}.form.depth`], 1);
        if (/細く|狭く|スリム/.test(remaining)) nudge([`${target}.form.width`, `${target}.form.depth`], -1);
        if (/大きく|大きめ/.test(remaining) && !changes.some((c) => c.op === 'scale')) changes.push({ op: 'scale', factor: round(1 + step) });
        if (/小さく|小さめ/.test(remaining) && !changes.some((c) => c.op === 'scale')) changes.push({ op: 'scale', factor: round(1 - step) });
      }
    }
  }

  // 9b. 内寸 → 外寸。幅・奥行きは肉厚と模様の溝の深さを両側に、高さは底厚を足す（この指示で変えた値を使う）。
  if (innerSets.length) {
    const latest = (path, fallback) => changes.findLast((change) => change.op === 'set' && change.path === path)?.value ?? fallback;
    // 肉厚・底厚は、範囲外の指定が適用時に丸められた後の値で足す（「肉厚 10mm」は上限 6mm になる）。
    const bounded = (key) => { const field = FORM_FIELDS.find((candidate) => candidate.key === key); return Math.min(field.max, Math.max(field.min, latest(`${main.id}.form.${key}`, main.form[key]))); };
    const wall = bounded('wall');
    const base = bounded('base');
    const kind = latest(`${main.id}.surface.kind`, main.surface.kind);
    const carved = kind === 'none' ? 0 : latest(`${main.id}.surface.depth`, preset.depth);
    // 刻み（1mm）へは切り上げる。最も近い値に丸めると、内寸が指定より狭くなることがある（肉厚 2.2mm で 84.4 → 84mm など）。
    for (const { change, key } of innerSets) {
      const { step } = FORM_FIELDS.find((field) => field.key === key);
      change.value = round(Math.ceil((change.value + (key === 'height' ? base : 2 * (wall + carved))) / step - 1e-9) * step);
    }
    const vertical = profile.every((point) => point.scale === profile[0].scale);
    assumptions.push(`内寸として読み、外寸の幅・奥行きは内寸 + ${carved ? `(肉厚 ${wall}mm + 模様の深さ ${carved}mm)` : `肉厚 ${wall}mm`} × 2、高さは内側の深さ + 底厚 ${base}mm にしました`
      + `（${FORM_FIELDS.find((field) => field.key === 'width').step}mm 単位に切り上げ）`
      + (vertical ? '。' : '。壁が垂直でない形では、内側の最も広い高さでの寸法です。'));
  }

  // 10. 素材・色
  for (const id of MATERIAL_IDS) if (new RegExp(`(^|[^a-z])${id.toLowerCase()}([^a-z]|$)`).test(text) && model.material !== id) set('material', id);
  const color = COLORS.find((candidate) => candidate.words.some((word) => text.includes(word.toLowerCase())));
  if (color && color.hex !== model.color) set('color', color.id);

  return {
    plan: { start, changes, intent: { summary: summary.join('、').slice(0, 200) || (changes.length ? '寸法や見た目の調整' : ''), assumptions: assumptions.slice(0, 6) } },
    unsupported,
  };
}
