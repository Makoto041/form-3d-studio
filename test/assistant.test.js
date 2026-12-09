// 変更操作（プラン）・差分・旧形式からの変換・モックの解釈。外部通信なし。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { respond, usesModel } from '../shared/assistant.js';
import { checkDesign, isModel, validateDesign } from '../shared/design.js';
import { inspectMesh } from '../shared/geometry/inspect.js';
import { buildModel } from '../shared/model/build.js';
import { applyChanges, diffModels } from '../shared/model/edit.js';
import { planFromPrompt } from '../shared/model/interpret.js';
import { applyPlan, validatePlan } from '../shared/model/plan.js';
import { ARCHETYPES, getArchetype, getSample } from '../shared/model/samples.js';
import { upgradeSpec } from '../shared/model/upgrade.js';
import { buildMesh, defaultSpec } from '../shared/spec.js';

before(() => loadKernel());

const sample = (id) => structuredClone(getSample(id).model);
const round2 = (x) => Number(x.toFixed(2));
const intent = { summary: 'テスト', assumptions: [] };
/** 2 つの設計で値が違う項目の住所を列挙する。 */
function changedPaths(a, b, path = '') {
  if (a === b) return [];
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return [path];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => changedPaths(a[key], b[key], path ? `${path}.${key}` : key));
}

test('変更操作: 書いた項目だけが変わり、元の設計は変更されない', () => {
  const before = sample('spiral');
  const frozen = JSON.stringify(before);
  const { model, notes } = applyChanges(before, [
    { op: 'set', path: 'body.form.height', value: 150 },
    { op: 'set', path: 'body.surface.twist', value: 20 },
    { op: 'set', path: 'color', value: 'navy' },
  ]);
  assert.equal(JSON.stringify(before), frozen);
  assert.deepEqual(changedPaths(before, model).sort(), ['color', 'parts.0.form.height', 'parts.0.surface.twist']);
  assert.deepEqual(notes, []);
  assert.deepEqual(diffModels(before, model).map((change) => change.text), ['色 ストーン → ネイビー', '高さ 186mm → 150mm', '模様のひねり 48° → 20°']);
  assert.deepEqual(diffModels(before, before), []);
});

test('変更操作: 大きさの変更は外形と模様を同じ比率で変え、肉厚・底厚・すき間・仕切りの厚さは保つ', () => {
  const duo = sample('duo');
  const { model } = applyChanges(duo, [{ op: 'scale', factor: 0.8 }]);
  const [body, saucer] = model.parts;
  assert.deepEqual([body.form.width, body.form.depth, body.form.height], [122, 122, 110]);
  assert.equal(body.surface.depth, 2); // 2.4 × 0.8 = 1.92 → 刻み 0.2
  assert.equal(body.features.drain.diameter, 6.5); // 8 × 0.8 = 6.4 → 刻み 0.5
  assert.deepEqual([body.form.wall, body.form.base, body.features.drain.count], [2.4, 3, 5]);
  assert.equal(saucer.fit.clearance, 2);
  assert.equal(saucer.form.wall, duo.parts[1].form.wall);
  assert.deepEqual(body.profile, duo.parts[0].profile, '輪郭（比率）は変わらない');
  assert.equal(checkDesign(model), null);

  const modular = applyChanges(sample('modular'), [{ op: 'scale', factor: 1.1 }]).model.parts[0];
  assert.equal(modular.features.dividers.thickness, 1.6);
  assert.deepEqual([modular.features.dividers.columns, modular.features.dividers.rows], [3, 2]);
  // 範囲を超える拡大は上限で止め、理由を残す
  const big = applyChanges(sample('spiral'), [{ op: 'scale', factor: 2 }]);
  assert.equal(big.model.parts[0].form.width, 250);
  assert.ok(big.notes.some((note) => /幅は 40〜250mm の範囲のため、250mm にしました/.test(note)));
});

test('変更操作: 模様・加工・部品の追加と削除', () => {
  const plain = sample('organic');
  const ribbed = applyChanges(plain, [{ op: 'set', path: 'body.surface.kind', value: 'ribs' }]).model;
  assert.deepEqual(ribbed.parts[0].surface, { kind: 'ribs', count: 30, depth: 3, twist: 0, fade: 'ends' }, '「なし」から選ぶと、その模様の初期値が入る');
  assert.deepEqual(diffModels(plain, ribbed).map((change) => change.text), ['模様 なし → リブ（数 30・深さ 3mm・模様のひねり 0°）']);
  const flutes = applyChanges(sample('spiral'), [{ op: 'set', path: 'body.surface.kind', value: 'flutes' }]).model;
  assert.deepEqual([flutes.parts[0].surface.count, flutes.parts[0].surface.twist], [28, 48], 'すでに模様があるなら数やひねりは保つ');

  const withDrain = applyChanges(plain, [{ op: 'feature', part: 'body', kind: 'drain', enabled: true }, { op: 'set', path: 'body.features.drain.count', value: 3 }]).model;
  assert.equal(withDrain.parts[0].features.drain.count, 3);
  assert.deepEqual(applyChanges(withDrain, [{ op: 'feature', part: 'body', kind: 'drain', enabled: false }]).model, plain);

  const set = applyChanges(sample('ridge'), [{ op: 'part', role: 'saucer', enabled: true }]).model;
  assert.deepEqual(set.parts.map((part) => [part.id, part.fit?.to ?? null]), [['body', null], ['saucer', 'body']]);
  assert.deepEqual(diffModels(sample('ridge'), set).map((change) => change.text), ['受け皿を追加']);
  assert.equal(validateDesign(set).ok, true);
  assert.equal(checkDesign(set), null);
  assert.deepEqual(applyChanges(set, [{ op: 'part', role: 'saucer', enabled: true }]).model, set, '2 個目は増やさない');
  assert.deepEqual(applyChanges(set, [{ op: 'part', role: 'saucer', enabled: false }]).model, sample('ridge'));
});

test('変更操作: 不正な操作が 1 つでもあれば全体を適用しない', () => {
  const before = sample('spiral');
  for (const changes of [
    [{ op: 'set', path: 'body.form.height', value: 100 }, { op: 'set', path: 'body.form.nope', value: 1 }],
    [{ op: 'set', path: 'body.form.height', value: Number.NaN }],
    [{ op: 'set', path: 'body.form.inner', value: 'hollow' }],
    [{ op: 'delete', path: 'body' }],
    [{ op: 'scale', factor: 0 }],
    [{ op: 'scale', factor: 1, part: 'lid' }],
    [{ op: 'profile', part: 'body' }],
    [{ op: 'feature', part: 'saucer', kind: 'drain', enabled: true }],
    [null],
    'not-an-array',
  ]) {
    assert.throws(() => applyChanges(before, changes), Error, JSON.stringify(changes));
  }
  assert.deepEqual(before, sample('spiral'));
});

test('プラン: 構造を確かめてから適用し、作り直しでは素材と色を引き継ぐ', () => {
  assert.equal(validatePlan({ start: 'current', changes: [], intent }), null);
  for (const plan of [null, { start: 'teapot', changes: [], intent }, { start: 'current', changes: {}, intent }, { start: 'current', changes: [{ op: 'eval' }], intent },
    { start: 'current', changes: [], intent: { summary: 5 } }, { start: 'current', changes: [], intent: { summary: 'x', assumptions: ['a'.repeat(161)] } },
    { start: 'current', changes: Array(41).fill({ op: 'scale', factor: 1 }), intent }]) {
    assert.match(validatePlan(plan), /./);
    assert.equal(applyPlan(sample('spiral'), plan).ok, false);
  }
  assert.equal(applyPlan(null, { start: 'current', changes: [], intent }).ok, false);

  const current = { ...sample('spiral'), material: 'PETG', color: '#34435e' };
  const created = applyPlan(current, { start: 'vase', changes: [{ op: 'set', path: 'body.form.height', value: 240 }], intent });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.deepEqual([created.spec.material, created.spec.color, created.spec.parts[0].form.height], ['PETG', '#34435e', 240]);
  assert.deepEqual(created.changes, [], '作り直しでは差分の一覧を出さない');
  assert.deepEqual(current.color, '#34435e');
  for (const archetype of ARCHETYPES) assert.equal(applyPlan(null, { start: archetype.id, changes: [], intent }).ok, true, archetype.id);

  const edited = applyPlan(current, { start: 'current', changes: [{ op: 'set', path: 'body.form.wall', value: 9 }], intent });
  assert.equal(edited.spec.parts[0].form.wall, 6);
  assert.equal(edited.changes.length, 1);
  assert.equal(edited.converted, false);
  assert.ok(edited.notes.length >= 1);
});

test('旧形式からの変換: 寸法と輪郭を引き継ぎ、成立する形になる（近似）', () => {
  for (const type of ['planter', 'tray', 'saucer']) {
    const v1 = defaultSpec(type);
    const v2 = upgradeSpec(v1);
    assert.equal(validateDesign(v2).ok, true, type);
    assert.equal(checkDesign(v2), null, type);
    assert.deepEqual([v2.name, v2.material, v2.color], [v1.name, v1.material, v1.color]);
    const a = inspectMesh(buildMesh(v1, 'preview'));
    const b = inspectMesh(buildModel(v2, { quality: 'preview' }).parts[0].mesh);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(a.dimensions[i] - b.dimensions[i]) <= Math.max(1.5, a.dimensions[i] * 0.02), `${type} 外寸[${i}] ${a.dimensions[i]} → ${b.dimensions[i]}`);
    assert.ok(Math.abs(a.volume - b.volume) / a.volume < 0.2, `${type} 体積 ${a.volume} → ${b.volume}`);
  }
  const ribbed = upgradeSpec(defaultSpec('planter'));
  assert.equal(ribbed.parts[0].surface.kind, 'ribs');
  const already = getSample('duo').model;
  assert.deepEqual(upgradeSpec(already), already);
  assert.notEqual(upgradeSpec(already), already, '複製を返す');
});

test('モック: 指示例を、設計意図つきの変更として反映する', () => {
  const say = (prompt, current) => {
    const result = respond(prompt, current);
    if (result.changed) {
      assert.equal(validateDesign(result.spec).ok, true, prompt);
      assert.equal(checkDesign(result.spec), null, prompt);
    }
    return result;
  };
  // 「陶器のような高級感のある6号鉢カバーを作って。」
  let r = say('陶器のような高級感のある6号鉢カバーを作って。', null);
  assert.equal(r.changed, true);
  assert.equal(r.plan.start, 'planter');
  let body = r.spec.parts[0];
  const widest = (part) => Math.max(...part.profile.map((p) => p.scale));
  /** 高さ at（制御点）での外径。幅は最も太い位置の実寸で、輪郭は相対値。 */
  const outerAt = (part, index) => part.form.width * part.profile.at(index).scale / widest(part);
  assert.ok(body.profile.at(-1).scale < widest(body), '口元をわずかに絞る');
  const mouthInner = outerAt(body, -1) - 2 * body.form.wall;
  assert.ok(mouthInner >= 186 && mouthInner <= 192, `絞った口でも 6 号鉢（直径約 180mm）が入る: 内径 ${mouthInner}`);
  assert.equal(body.form.width, 203);
  assert.match(r.reply, /前提: 6 号鉢を直径約 180mm とみなし/);
  assert.match(r.reply, /釉薬の質感や光沢は形では表せません/);
  let current = r.spec;

  // 「上部を少し絞って、下部を膨らませて。」: 輪郭が変わり、最も太い位置が変わるぶんだけ幅・奥行きが追従する。
  // 指示していない高さ（足元・肩）の実寸は変わらない。
  r = say('上部を少し絞って、下部を膨らませて。', current);
  assert.deepEqual([...new Set(changedPaths(current, r.spec).map((path) => (path.startsWith('parts.0.profile') ? 'parts.0.profile' : path)))].sort(),
    ['parts.0.form.depth', 'parts.0.form.width', 'parts.0.profile']);
  assert.ok(outerAt(r.spec.parts[0], -1) < outerAt(current.parts[0], -1) - 5, '口が細くなる');
  assert.ok(outerAt(r.spec.parts[0], 1) > outerAt(current.parts[0], 1) + 5, '胴が太くなる');
  for (const index of [0, 2]) assert.ok(Math.abs(outerAt(r.spec.parts[0], index) - outerAt(current.parts[0], index)) < 1, `触れていない高さ（制御点 ${index}）の太さは変わらない`);
  assert.equal(r.spec.parts[0].form.width, Math.round(203 * widest(r.spec.parts[0])));
  assert.match(r.reply, /変更点: |変更しました: /);
  assert.match(r.reply, /本体の幅|幅 203mm → 221mm/);
  assert.match(r.reply, /指示していない高さの太さを保つため/);
  assert.match(r.reply, /ほかの値は変えていません/);
  current = r.spec;

  // 「縦のリブを滑らかな曲線にして。」: 模様だけが変わる
  r = say('縦のリブを滑らかな曲線にして。', current);
  assert.deepEqual([...new Set(changedPaths(current, r.spec).map((path) => path.split('.').slice(0, 3).join('.')))], ['parts.0.surface']);
  assert.equal(r.spec.parts[0].surface.kind, 'ribs');
  assert.notEqual(r.spec.parts[0].surface.twist, 0);
  assert.match(r.reply, /前提: 「曲線」は/);
  current = r.spec;

  // 「デザインは維持したまま、サイズを20%小さくして。」
  r = say('デザインは維持したまま、サイズを20%小さくして。', current);
  body = r.spec.parts[0];
  assert.equal(body.form.width, Math.round(current.parts[0].form.width * 0.8));
  assert.equal(body.form.height, Math.round(current.parts[0].form.height * 0.8));
  assert.deepEqual([body.form.wall, body.form.base], [current.parts[0].form.wall, current.parts[0].form.base]);
  assert.deepEqual(body.profile, current.parts[0].profile);
  assert.deepEqual([body.surface.kind, body.surface.count, body.surface.twist], [current.parts[0].surface.kind, current.parts[0].surface.count, current.parts[0].surface.twist]);
  current = r.spec;

  // 「受け皿と本体を別部品にして。」: 本体は変わらず、部品が増える
  r = say('受け皿と本体を別部品にして。', current);
  assert.deepEqual(r.spec.parts[0], current.parts[0]);
  assert.deepEqual(r.spec.parts.map((part) => part.role), ['body', 'saucer']);
  assert.match(r.reply, /本体に排水穴はありません/);

  // 「左右非対称の有機的な花瓶にして。」: 別の種類なので作り直す
  r = say('左右非対称の有機的な花瓶にして。', current);
  assert.equal(r.plan.start, 'vase');
  assert.ok(r.spec.parts[0].form.organic > 0);
  assert.ok(r.spec.parts[0].form.leanX !== 0 || r.spec.parts[0].form.leanY !== 0);
  assert.ok(r.spec.parts[0].form.height > r.spec.parts[0].form.width);

  // 「デスク用のトレーに仕切りを追加して。」: 旧形式の作品は変換して反映し、そのことを伝える
  const tray = defaultSpec('tray');
  r = say('デスク用のトレーに仕切りを追加して。', tray);
  assert.equal(isModel(r.spec), true);
  assert.ok(r.spec.parts[0].features.dividers);
  assert.deepEqual([r.spec.parts[0].form.width, r.spec.parts[0].form.depth, r.spec.parts[0].form.height], [tray.params.width, tray.params.depth, tray.params.height]);
  assert.match(r.reply, /新しい造形エンジンの設計に変換しました（形は近似です/);
  assert.deepEqual(tray, defaultSpec('tray'), '入力は変更しない');
});

test('モック: 未対応の要求は反映したふりをせず、対応できないことを伝える', () => {
  const current = sample('modular');
  const r = respond('蓋をつけて名前を刻印して', current);
  assert.equal(r.changed, false);
  assert.deepEqual(r.spec, current);
  assert.match(r.reply, /未対応のため反映していません: .*刻印.*蓋|未対応のため反映していません: .*蓋.*刻印/);
  // 一部だけ対応できる指示は、できた部分だけ反映して残りを明示する
  const partial = respond('高さを 70mm にして、ねじ式の蓋もつけて', current);
  assert.equal(partial.changed, true);
  assert.equal(partial.spec.parts[0].form.height, 70);
  assert.match(partial.reply, /未対応のため反映していません/);
  // 結び付けられない指示では形を変えない
  const vague = respond('いい感じにして', current);
  assert.equal(vague.changed, false);
  assert.deepEqual(vague.spec, current);
  // 成立しない組み合わせは、理由を伝えて元の形を保つ
  const impossible = respond('排水穴を9個、穴の直径を20mmに', setDrain(sample('duo')));
  assert.equal(impossible.changed, false);
  assert.match(impossible.reply, /形が成立しません|適用できませんでした/);
});

function setDrain(model) {
  model.parts[0].form.width = model.parts[0].form.depth = 60;
  return model;
}

test('モック: 旧形式の作品への単純な寸法指示は、旧形式のまま扱う（保存済みデータとの互換）', () => {
  const planter = defaultSpec('planter');
  assert.equal(usesModel('高さを150mmに', planter), false);
  const r = respond('高さを150mmに', planter);
  assert.equal(r.spec.version, 1);
  assert.equal(r.spec.params.height, 150);
  assert.equal(respond('受け皿を作って', null).spec.type, 'saucer');
  assert.equal(usesModel('高さを150mmに', sample('spiral')), true);
  assert.equal(usesModel('花瓶を作って', null), true);
  const { plan } = planFromPrompt('高さを150mmに', sample('spiral'), {});
  assert.deepEqual(plan.changes, [{ op: 'set', path: 'body.form.height', value: 150 }]);
});

test('モック: 小数の寸法（12.5cm・1.8mm）を、小数点で文を切らずに読む', () => {
  const pebble = sample('pebble');
  const form = (prompt) => respond(prompt, pebble).spec.parts[0].form;
  assert.equal(form('高さを 12.5cm に').height, 125);
  assert.equal(form('肉厚を 1.8mm に').wall, 1.8);
  assert.equal(form('高さを１２．５ｃｍに').height, 125, '全角の数字と小数点');
  assert.equal(form('底厚を 2.4 mm に').base, 2.4);
  // 小数点を含む指示を、読点・句点・カンマで区切って並べても、それぞれを読む
  const several = form('高さを12.5cmに、肉厚を1.8mmに。幅を 9.5 cm に,奥行きを 8.0cm に');
  assert.deepEqual([several.height, several.wall, several.width, several.depth], [125, 1.8, 95, 80]);
  // 文の終わりのピリオドでは区切る（次の文の数字とつながない）
  const sentences = form('高さを 60 に. 幅を 150 に');
  assert.deepEqual([sentences.height, sentences.width], [60, 150]);
  assert.deepEqual(planFromPrompt('肉厚を 1.8mm に', pebble, {}).plan.changes, [{ op: 'set', path: 'body.form.wall', value: 1.8 }]);
});

test('差分とプラン: 名前の変更も変更点として数える。変更のないプランは今の設計をそのまま返す', () => {
  const pebble = sample('pebble');
  const renamed = { ...pebble, name: '窓辺の鉢' };
  assert.deepEqual(diffModels(pebble, renamed).map((change) => change.text), ['名前 「Pebble」 → 「窓辺の鉢」']);
  assert.deepEqual(diffModels(pebble, sample('pebble')), []);
  const applied = applyPlan(pebble, { intent, start: 'current', changes: [{ op: 'set', path: 'name', value: '窓辺の鉢' }] });
  assert.equal(applied.ok, true);
  assert.equal(applied.spec.name, '窓辺の鉢');
  assert.equal(applied.changes.length, 1);

  // 旧形式の受け皿（高さ 8mm は新形式の範囲外）: 変更のないプランでは、変換も高さの調整も起こさない
  const saucer = defaultSpec('saucer');
  saucer.params.height = 8;
  const idle = applyPlan(saucer, { intent, start: 'current', changes: [] });
  assert.deepEqual([idle.ok, idle.converted, idle.changes, idle.notes], [true, false, [], []]);
  assert.deepEqual(idle.spec, saucer);
  // 実際に何かを変えるプランでは変換し、範囲に合わせた調整を変更点と注記の両方に示す（黙って変えない）
  const changed = applyPlan(saucer, { intent, start: 'current', changes: [{ op: 'set', path: 'body.form.wall', value: 3 }] });
  assert.equal(changed.converted, true);
  assert.ok(changed.changes.some((change) => /高さ 8mm → 10mm/.test(change.text)));
  assert.ok(changed.notes.some((note) => /高さを 8mm から 10mm に調整/.test(note)));
});

test('モック: 受け皿を追加する指示と同時の寸法指定は、受け皿に適用する（本体へ回さない）', () => {
  const planter = structuredClone(getArchetype('planter').model);
  const bodyHeight = planter.parts[0].form.height;
  const parts = (prompt, current) => {
    const r = respond(prompt, current);
    return { body: r.spec.parts.find((part) => !part.fit), saucer: r.spec.parts.find((part) => part.role === 'saucer') ?? null, reply: r.reply, spec: r.spec };
  };
  // 追加と寸法を同じ指示で
  const added = parts('受け皿を追加、受け皿の高さを20mmに', planter);
  assert.equal(added.body.form.height, bodyHeight, '本体の高さは変わらない');
  assert.equal(added.saucer.form.height, 20);
  assert.equal(checkDesign(added.spec), null);
  // 相対指定（基準は、追加される受け皿の既定値 16mm）と、肉厚・すき間
  const relative = parts('受け皿を追加して、受け皿の高さを 4mm 高く、受け皿の肉厚を 2.4mm に', planter);
  assert.deepEqual([relative.body.form.height, relative.saucer.form.height, relative.saucer.form.wall], [bodyHeight, 20, 2.4]);
  assert.equal(relative.body.form.wall, planter.parts[0].form.wall);
  // 本体と受け皿を別々の節で指定する
  const both = parts('高さを150mmに、受け皿を追加、受け皿の高さを18mmに', planter);
  assert.deepEqual([both.body.form.height, both.saucer.form.height], [150, 18]);
  // すでに受け皿がある設計では、従来どおり受け皿だけが変わる
  const duo = sample('duo');
  const edited = parts('受け皿の高さを22mmに', duo);
  assert.deepEqual([edited.body.form.height, edited.saucer.form.height], [duo.parts.find((part) => !part.fit).form.height, 22]);
  // 受け皿を削除する指示の中の「受け皿の高さ」は、本体へ回さず、適用しないことを伝える
  const removed = parts('受け皿を削除、受け皿の高さを20mmに', duo);
  assert.equal(removed.saucer, null);
  assert.equal(removed.body.form.height, duo.parts.find((part) => !part.fit).form.height);
  assert.match(removed.reply, /受け皿が無いため/);
  // 受け皿を外しつつ本体の寸法を変える指示は、本体に適用する
  const bodyOnly = parts('受け皿をなしにして高さを150mmに', duo);
  assert.deepEqual([bodyOnly.saucer, bodyOnly.body.form.height], [null, 150]);
  // プランの順序: 部品の追加が、その部品への設定より前にある
  const { plan } = planFromPrompt('受け皿を追加、受け皿の高さを20mmに', planter, Object.fromEntries(ARCHETYPES.map((archetype) => [archetype.id, archetype.model])));
  assert.deepEqual(plan.changes, [{ op: 'part', role: 'saucer', enabled: true }, { op: 'set', path: 'saucer.form.height', value: 20 }]);
});

test('合わせる部品（受け皿）への幅・奥行き・直径の指定は、実形状に効かないので適用せず理由を返す', () => {
  const duo = sample('duo');
  const saucerOf = (spec) => spec.parts.find((part) => part.fit);
  const before = saucerOf(duo).form;
  for (const prompt of ['受け皿の直径を200mmに', '受け皿の幅を200mmに', '受け皿の奥行きを2倍に']) {
    const r = respond(prompt, duo);
    assert.deepEqual([saucerOf(r.spec).form.width, saucerOf(r.spec).form.depth], [before.width, before.depth], prompt);
    assert.doesNotMatch(r.reply, /→ 200mm/, prompt);
    assert.match(r.reply, /受け皿の幅・奥行きは本体の足元とすき間から決まるため/, prompt);
  }
  // 効く項目（高さ）と一緒に指定したときは、高さだけ適用して理由も伝える
  const mixed = respond('受け皿の直径を200mmに、受け皿の高さを22mmに', duo);
  assert.deepEqual([saucerOf(mixed.spec).form.width, saucerOf(mixed.spec).form.height], [before.width, 22]);
  assert.match(mixed.reply, /決まるため/);
  // AI のプラン（set）でも同じ: 値は変えず、注記に理由を出す
  const planned = applyPlan(duo, { intent, start: 'current', changes: [{ op: 'set', path: `${saucerOf(duo).id}.form.width`, value: 200 }] });
  assert.equal(planned.ok, true);
  assert.equal(saucerOf(planned.spec).form.width, before.width);
  assert.ok(planned.notes.some((note) => /決まるため/.test(note)));
  assert.deepEqual(planned.changes, []);
});

test('モック: 寸法の名前がついた百分率は、その寸法だけを変える（「仕切りの厚さを 20% 厚く」を全体の拡大にしない）', () => {
  const organizer = structuredClone(getArchetype('organizer').model);
  const o = organizer.parts[0];
  const r = respond('仕切りの厚さを20%厚く', organizer);
  const p = r.spec.parts[0];
  assert.deepEqual([p.form.width, p.form.depth, p.form.height], [o.form.width, o.form.depth, o.form.height], '本体の外寸は変わらない');
  // 1.6mm の 20% 増し（1.92mm）を、項目の刻みに合わせた値
  assert.ok(p.features.dividers.thickness > o.features.dividers.thickness && p.features.dividers.thickness <= o.features.dividers.thickness * 1.3, `仕切りの厚さ ${p.features.dividers.thickness}`);
  assert.doesNotMatch(r.reply, /全体を/);
  // 肉厚・壁厚・面取りなど、ほかの寸法語でも同じ
  for (const prompt of ['壁厚を20%厚く', '面取りを50%大きく']) {
    const q = respond(prompt, organizer).spec.parts[0];
    assert.deepEqual([q.form.width, q.form.height], [o.form.width, o.form.height], prompt);
  }
  // 寸法の名前のない百分率は、従来どおり全体の拡大
  assert.equal(respond('サイズを20%大きく', organizer).spec.parts[0].form.width, o.form.width * 1.2);
});

test('モック: 寸法の名前がついた倍率は、その寸法だけを変える（全体の拡大にしない）', () => {
  const planter = structuredClone(getArchetype('planter').model);
  const { width, depth, height, wall } = planter.parts[0].form;
  const form = (prompt) => respond(prompt, planter).spec.parts[0].form;
  const tall = form('高さを1.2倍に');
  assert.deepEqual([tall.width, tall.depth, tall.height], [width, depth, round2(height * 1.2)]);
  const wide = form('幅を 1.2 倍に、高さは 0.5 倍に');
  assert.deepEqual([wide.width, wide.depth, wide.height], [round2(width * 1.2), depth, height * 0.5]);
  assert.equal(form('肉厚を2倍に').wall, wall * 2);
  // 寸法の名前が無い倍率・「全体を」は、従来どおり全体の拡大
  const all = form('1.2倍に');
  assert.deepEqual([all.width, all.height], [round2(width * 1.2), round2(height * 1.2)]);
  assert.equal(form('全体を 0.5 倍に').width, width * 0.5);
  assert.deepEqual(planFromPrompt('高さを1.2倍に', planter, {}).plan.changes, [{ op: 'set', path: 'body.form.height', value: round2(height * 1.2) }]);
});

test('モック: 加工の名前がついた寸法は、その加工の項目へ。対応しない指定は本体へ回さずに断る', () => {
  const planter = structuredClone(getArchetype('planter').model);
  const body = planter.parts[0].form;
  const run = (prompt, current = planter) => {
    const r = respond(prompt, current);
    return { form: r.spec.parts[0].form, features: r.spec.parts[0].features, reply: r.reply, spec: r.spec };
  };
  const unchanged = (form) => assert.deepEqual([form.width, form.depth, form.height, form.wall], [body.width, body.depth, body.height, body.wall], '本体の寸法は変わらない');

  // 追加と同時の指定
  const grips = run('持ち手を追加、持ち手の幅を40mmに');
  unchanged(grips.form);
  assert.deepEqual(grips.features.grips, { width: 40, depth: 9 });
  assert.equal(checkDesign(grips.spec), null);
  const both = run('持ち手を追加して、持ち手の幅を 4cm、持ち手の深さを 12mm に、高さを150mmに');
  assert.deepEqual([both.features.grips, both.form.height, both.form.width], [{ width: 40, depth: 12 }, 150, body.width]);
  // すでにある加工への指定（相対・倍率）
  const withGrips = grips.spec;
  assert.equal(run('持ち手の幅を 5mm 広く', withGrips).features.grips.width, 45);
  assert.equal(run('取っ手の幅を1.25倍に', withGrips).features.grips.width, 50);
  // 仕切り: 厚さは mm、高さは割合。mm の高さは適用せず、本体の高さも変えない
  const organizer = structuredClone(getArchetype('organizer').model);
  const o = organizer.parts[0];
  const thick = respond('仕切りの厚さを2.4mmに', organizer).spec.parts[0];
  assert.deepEqual([thick.features.dividers.thickness, thick.form.height], [2.4, o.form.height]);
  const ratio = respond('仕切りの高さを60%に', organizer).spec.parts[0];
  assert.deepEqual([ratio.features.dividers.height, ratio.form.height], [0.6, o.form.height]);
  const mm = respond('仕切りの高さを50mmに', organizer);
  assert.deepEqual([mm.spec.parts[0].form.height, mm.spec.parts[0].features.dividers.height], [o.form.height, o.features.dividers.height]);
  assert.match(mm.reply, /割合（30〜100%）/);
  const added = run('仕切りを追加、仕切りの高さを50mmに');
  unchanged(added.form);
  // 対応する項目が無い指定・加工を外す指示の中の指定は、断る
  const none = run('持ち手を追加、持ち手の厚みを5mmに');
  unchanged(none.form);
  assert.match(none.reply, /持ち手の「厚み」は指定できません/);
  const removed = run('持ち手を削除、持ち手の幅を40mmに', withGrips);
  assert.equal(removed.features.grips, undefined);
  assert.equal(removed.form.width, body.width);
  assert.match(removed.reply, /持ち手が無いため/);
});

test('モック: 排水穴・すき間・「半分」・形に無い部位への寸法指定', () => {
  const planter = structuredClone(getArchetype('planter').model);
  const body = planter.parts[0].form;
  const run = (prompt, current = planter) => respond(prompt, structuredClone(current));
  // 追加と同時の排水穴の寸法（追加前は項目が無いので、既定値を基準にする）
  assert.deepEqual(run('排水穴を追加、穴の直径を10mmに').spec.parts[0].features.drain, { count: 5, diameter: 10, spread: 0.5 });
  assert.deepEqual(run('排水穴を追加、排水穴の数を3つに').spec.parts[0].features.drain, { count: 3, diameter: 8, spread: 0.5 });
  assert.equal(run('排水穴を追加、排水穴の直径を1.5倍に').spec.parts[0].features.drain.diameter, 12);
  // すき間の倍率は、全体の拡大ではなく受け皿のすき間だけ
  const duo = sample('duo');
  const gap = run('受け皿のすき間を2倍に', duo).spec;
  assert.equal(gap.parts.find((part) => part.fit).fit.clearance, duo.parts.find((part) => part.fit).fit.clearance * 2);
  assert.deepEqual(gap.parts.find((part) => !part.fit).form, duo.parts.find((part) => !part.fit).form);
  // 「高さを半分に」は高さだけ。「サイズを半分に」は全体
  const half = run('高さを半分に').spec.parts[0].form;
  assert.deepEqual([half.width, half.height], [body.width, body.height / 2]);
  assert.equal(run('サイズを半分に').spec.parts[0].form.width, body.width / 2);
  // 形として持っていない部位の寸法は、本体へ回さない
  for (const prompt of ['脚の高さを5mmに', '縁の高さを10mmに', '蓋の直径を100mmに', '首の幅を30mmに']) {
    const r = run(prompt);
    assert.equal(r.changed, false, prompt);
    assert.deepEqual(r.spec.parts[0].form, body, prompt);
    assert.match(r.reply, /形は変えていません/, prompt);
  }
  // 本体を指す言い方は、従来どおり本体へ
  assert.equal(run('鉢の高さを150mmに').spec.parts[0].form.height, 150);
  assert.equal(run('本体の幅を180mmに').spec.parts[0].form.width, 180);
  assert.equal(run('底の厚さを3mmに').spec.parts[0].form.base, 3);
});
