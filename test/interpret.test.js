import test from 'node:test';
import assert from 'node:assert/strict';
import { interpret } from '../shared/interpret.js';
import { defaultSpec, validateSpec } from '../shared/spec.js';

const run = (prompt, current = null) => interpret(prompt, current);

test('新規作成: 形状語から種類を選ぶ（受け皿 > トレー > 鉢カバー）', () => {
  assert.equal(run('鉢カバーを作って').spec.type, 'planter');
  assert.equal(run('ペントレーがほしい').spec.type, 'tray');
  assert.equal(run('鉢の受け皿を作って').spec.type, 'saucer');
  assert.equal(run('saucer please').spec.type, 'saucer');
  assert.equal(run('何か作って').spec.type, 'planter');
  assert.match(run('鉢カバーを作って').reply, /作成しました/);
});

test('絶対指定: 寸法語 + 数値（mm / cm）', () => {
  const s = run('直径18cm、高さ150mm、肉厚3mmの鉢カバー').spec.params;
  assert.equal(s.diameter, 180);
  assert.equal(s.height, 150);
  assert.equal(s.wall, 3);
  const t = run('幅200 奥行き90 高さ22のトレー').spec.params;
  assert.deepEqual([t.width, t.depth, t.height], [200, 90, 22]);
  const x = run('200x90x22のペントレー').spec.params;
  assert.deepEqual([x.width, x.depth, x.height], [200, 90, 22]);
  const r = run('リブを40本、ねじれを-30度に').spec.params;
  assert.deepEqual([r.ribs, r.twist], [40, -30]);
});

test('相対指定: 数値つき・数値なしの増減を現在の設計に適用する', () => {
  const base = defaultSpec('planter');
  assert.equal(run('高さを20mm高くして', base).spec.params.height, 210);
  assert.equal(run('直径を1cm小さく', base).spec.params.diameter, 198);
  // 「大きく」が数値つき指定で消費され、高さまで変わらないこと
  assert.equal(run('直径を10mm大きく', base).spec.params.height, 190);
  const taller = run('もう少し高く', base).spec.params;
  assert.equal(taller.height, 209);
  assert.equal(taller.diameter, 208);
  const smaller = run('かなり小さく', base).spec.params;
  assert.ok(smaller.diameter < 208 && smaller.height < 190);
  assert.equal(run('壁を厚くして', base).spec.params.wall, 2.8);
});

test('語の取り違えを避ける: 模様の深さ ≠ 高さ、内径 ≠ 外径', () => {
  const base = defaultSpec('planter');
  const deep = run('模様の深さを5mmに', base).spec.params;
  assert.equal(deep.depth, 5);
  assert.equal(deep.height, 190);
  const inner = run('内径150mm', base).spec.params;
  assert.equal(inner.diameter, 161); // 150 + 2 × (肉厚 2.4 + 模様 3) = 160.8 → 161
  const more = run('模様をもっと深く', base).spec.params;
  assert.ok(more.depth > 3);
  assert.equal(more.height, 190);
});

test('逆算: 「直径15cmの鉢が入る」は内寸から外径を決める', () => {
  const r = run('直径15cmの鉢が入る鉢カバー');
  assert.equal(r.spec.params.diameter, 165); // 150 + ゆとり 4 + 2 × (肉厚 2.4 + 模様 3) = 164.8 → 165
  assert.match(r.reply, /逆算/);
});

test('連携: 鉢カバーに合う受け皿は底より一回り大きくなる', () => {
  const planter = defaultSpec('planter');
  const r = run('この鉢に合う受け皿を作って', planter);
  assert.equal(r.spec.type, 'saucer');
  const foot = planter.params.diameter * (1 - planter.params.taper / 100);
  assert.ok(r.spec.params.diameter > foot + 10);
  assert.equal(r.spec.material, planter.material);
});

test('スタイル・素材・色', () => {
  const base = defaultSpec('planter');
  const plain = run('シンプルにして', base).spec.params;
  assert.deepEqual([plain.ribs, plain.depth, plain.twist], [0, 0, 0]);
  const straight = run('ストレートな縦縞に', base).spec;
  assert.equal(straight.type, 'planter'); // 「ストレート」をトレーと誤認しない
  assert.equal(straight.params.twist, 0);
  const r = run('PETGでセージ色に', base);
  assert.equal(r.spec.material, 'PETG');
  assert.equal(r.spec.color, '#788a6e');
  assert.equal(run('plainにして', base).spec.material, 'PLA'); // "plain" を PLA と誤認しない
  assert.equal(run('角を丸く', defaultSpec('tray')).spec.params.corner, 24);
  assert.match(run('ベランダに置きたい', base).reply, /PETG|ASA/);
});

test('範囲外は丸めて知らせ、成立しない組み合わせは現在の形を保つ', () => {
  const big = run('直径500mmの鉢カバー');
  assert.equal(big.spec.params.diameter, 240);
  assert.match(big.reply, /調整しました/);
  const base = defaultSpec('planter');
  const broken = run('直径60mm 肉厚5mm 模様の深さ8mm 絞り25', base);
  assert.equal(broken.changed, false);
  assert.deepEqual(broken.spec, base);
  assert.match(broken.reply, /成立しません/);
});

test('解釈できない指示は設計を変えず、指示例を返す', () => {
  const base = defaultSpec('tray');
  const r = run('こんにちは', base);
  assert.equal(r.changed, false);
  assert.deepEqual(r.spec, base);
  assert.match(r.reply, /のように指示/);
});

test('変更の無い指示: すでにその値なら「すでにその値」と答え、刻みへの丸めと、形以外の頼みごとの行き先も伝える', () => {
  const base = run('直径15cmの鉢が入る鉢カバー、色はセージ').spec;
  // 読み取れたが、すでにその値（「結び付けられませんでした」とは言わない）
  for (const [prompt, expected] of [['色をセージに', /すでにその値です（色 セージ）。形は変えていません。/], ['高さを190mmに', /すでにその値です（高さ 190mm）/], ['PLAにして', /すでにその値です（素材 PLA）/]]) {
    const result = run(prompt, base);
    assert.equal(result.changed, false, prompt);
    assert.match(result.reply, expected);
    assert.doesNotMatch(result.reply, /結び付けられません/);
    assert.deepEqual(result.spec, base);
  }
  // すでにその値のものと、変わるものが混ざっていれば、変わった分だけを伝える
  const mixed = run('色をセージに、高さを150mmに', base);
  assert.equal(mixed.changed, true);
  assert.match(mixed.reply, /^変更しました: 高さ 190mm → 150mm。$/);
  // 範囲内の値を刻みに合わせたときは、黙って丸めない
  const rounded = run('高さを152.5mmに', base);
  assert.equal(rounded.spec.params.height, 153);
  assert.match(rounded.reply, /高さは 1mm 刻みのため、152\.5mm は 153mm として扱いました。/);
  assert.doesNotMatch(run('高さを152mmに', base).reply, /刻み/);
  // 形の指示ではない頼みごとには、その操作のある場所を示す
  const save = run('保存して', base);
  assert.equal(save.changed, false);
  assert.match(save.reply, /保存と書き出しは「保存・書き出し」/);
  // 読み取れない指示は、これまで通り指示例を返す
  assert.match(run('あいうえお', base).reply, /結び付けられませんでした/);
});

test('決定論的で、入力を破壊せず、常に検証を通る設計を返す', () => {
  const prompts = ['', '   ', '鉢カバー', '高さを-999mmに', '直径を0に', 'リブを1000本', '高さ9999999999999999999999', '×××', 'x'.repeat(500),
    '<script>alert(1)</script>', '{"type":"evil"}', '幅を1e9に', 'ねじれを強く', 'ねじれを逆に', '正方形のトレー', '丸いトレー 角ばった感じ', '深い受け皿 縁の開き40度',
    '肉厚0.1mm', '底厚100', '全部最大にして', 'ＰＥＴＧで　高さを　１５０ｍｍ'];
  for (const type of ['planter', 'tray', 'saucer']) {
    for (const prompt of prompts) {
      const current = defaultSpec(type);
      const frozen = JSON.stringify(current);
      const a = run(prompt, current);
      const b = run(prompt, current);
      assert.deepEqual(a, b, prompt);
      assert.equal(JSON.stringify(current), frozen, `入力が書き換わった: ${prompt}`);
      assert.ok(validateSpec(a.spec).ok, `${type} / ${prompt}`);
      assert.equal(typeof a.reply, 'string');
    }
  }
  assert.equal(run('ＰＥＴＧで　高さを　１５０ｍｍ', defaultSpec('planter')).spec.params.height, 150); // 全角も解釈する
});

test('範囲外の値を頼まれて、丸めた結果が現在値のままなら「すでにその値」と言わない', () => {
  const top = defaultSpec('planter');
  top.params.height = 240;
  const r = run('高さを999mmに', top);
  assert.equal(r.changed, false);
  assert.ok(!r.reply.includes('すでにその値'));
  assert.ok(!r.reply.includes('調整しました'));
  assert.match(r.reply, /高さは上限の 240mm のままです（50〜240mm）。形は変えていません。/);
  const thin = defaultSpec('planter');
  thin.params.wall = 1.6;
  const low = run('肉厚を0.5mmに', thin);
  assert.ok(!low.reply.includes('すでにその値'));
  assert.match(low.reply, /下限/);
  // 現在値と違う値へ調整されるときは、従来どおり調整を伝える
  assert.match(run('高さを999mmに', defaultSpec('planter')).reply, /240mm に調整しました/);
});
