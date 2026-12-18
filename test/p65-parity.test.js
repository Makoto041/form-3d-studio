// Phase 6.5 の変更（ケースの原型・内寸の読み替え・作れない物を断る）の差分試験: これまで通っていた指示の結果が main c3ae8ae と同じこと。
// 作品（作品なし／旧形式の既定とプリセット／version 2 のサンプル 6 件と原型 6 件／角ばった鉢カバー 2 件）× 指示文（test/fixtures/p65-parity.js の PROMPTS）
// について、旧形式・設計モデルのどちらで扱ったか、プラン、適用後の設計を指紋にして、main で測った値と比べる。
// 意図して変えた組み合わせは同じファイルの INTENDED に理由つきで列挙し、指紋から除いている（除いた組み合わせが本当に変わっていることも下で確かめる）。
//
// main の値の測り直し（指示文や作品を足したとき）: main c3ae8ae を一時ディレクトリに展開し、同じ関数をそのコードに当てる。
//   git archive c3ae8ae | tar -x -C <一時ディレクトリ>
//   で展開し、<一時ディレクトリ> の shared/ のモジュール（assistant・interpret・model/interpret・model/plan・model/samples・shapes/index・spec）を
//   parityWorks・parityDigests に渡して出力した値を、下の MAIN に書き込む。
import test from 'node:test';
import assert from 'node:assert/strict';
import { respond, usesModel } from '../shared/assistant.js';
import { interpret } from '../shared/interpret.js';
import { loadKernel } from '../shared/kernel.js';
import { planFromPrompt } from '../shared/model/interpret.js';
import { applyPlan } from '../shared/model/plan.js';
import { ARCHETYPES, SAMPLES } from '../shared/model/samples.js';
import { SHAPES } from '../shared/shapes/index.js';
import { defaultSpec } from '../shared/spec.js';
import { INTENDED, PROMPTS, isIntended, outcome, outcomeDigest, parityDigests, parityWorks } from './fixtures/p65-parity.js';

const modules = { usesModel, interpret, planFromPrompt, applyPlan, archetypes: Object.fromEntries(ARCHETYPES.map((archetype) => [archetype.id, archetype.model])) };
const works = parityWorks({ SHAPES, defaultSpec, SAMPLES, ARCHETYPES });

// main c3ae8ae で測った、指示文ごとの指紋（意図して変えた組み合わせを除く）。
const MAIN = {
  '陶器のような高級感のある6号鉢カバーを作って。': 'aa0ff0e0fb4a8b0b',
  '上部を少し絞って、下部を膨らませて。': '085c3c6fd008f041',
  '縦のリブを滑らかな曲線にして。': '0732890af446d2e4',
  'デザインは維持したまま、サイズを20%小さくして。': '698b3bc1091db894',
  '受け皿と本体を別部品にして。': 'c222d6ced9b59234',
  '左右非対称の有機的な花瓶にして。': 'a96f1abf62fe09e7',
  'デスク用のトレーに仕切りを追加して。': 'a40eeb54a5cf041b',
  '蓋をつけて名前を刻印して': 'f2bbe57d5f3310c1',
  '高さを 70mm にして、ねじ式の蓋もつけて': 'c1dc538e2dca508e',
  'いい感じにして': 'f2bbe57d5f3310c1',
  '排水穴を9個、穴の直径を20mmに': 'd62a8c3a13b3925c',
  '高さを150mmに': '2b869fb5ecaec47a',
  '受け皿を作って': '34a5761cba401158',
  '花瓶を作って': '027d5442d85cbe2a',
  '高さを 12.5cm に': '577c0ddfb025a02f',
  '肉厚を 1.8mm に': 'd7fa621be62534f4',
  '高さを12.5cmに、肉厚を1.8mmに。幅を 9.5 cm に,奥行きを 8.0cm に': 'db4396523be521b8',
  '受け皿を追加、受け皿の高さを20mmに': '1e864e06ea124ff3',
  '受け皿を削除、受け皿の高さを20mmに': '483b2ffdc15d6a10',
  '受け皿の直径を200mmに': '4efdd7101c5ffcfa',
  '仕切りの厚さを20%厚く': '7bdb617f430bc4d3',
  'サイズを20%大きく': 'fbb13f54ed639232',
  '高さを1.2倍に': '93cc8542ce3df2ec',
  '幅を 1.2 倍に、高さは 0.5 倍に': '391f5fc92878a6fa',
  '持ち手を追加して、持ち手の幅を 4cm、持ち手の深さを 12mm に、高さを150mmに': '547ee8b213a7e47e',
  '仕切りの高さを60%に': '162c4865c2082410',
  '排水穴を追加、排水穴の数を3つに': 'e75f1a05cadae596',
  '高さを半分に': '7e19607efc1f602b',
  '脚の高さを5mmに': 'c7323299b765658e',
  '鉢の高さを150mmに': '9bac2c077a37b9be',
  '本体の幅を180mmに': '8419cd50c619a1fb',
  '鉢カバーを作って': '53024f2a219517c9',
  'ペントレーがほしい': '6133f9e2dedbfdaf',
  '鉢の受け皿を作って': '34a5761cba401158',
  '何か作って': 'f2bbe57d5f3310c1',
  '直径18cm、高さ150mm、肉厚3mmの鉢カバー': '50059bc6b1ccadc2',
  '幅200 奥行き90 高さ22のトレー': '64b09a005ef51133',
  '200x90x22のペントレー': 'cd3cc69a6c011de9',
  'リブを40本、ねじれを-30度に': '5f842503b9a11a26',
  '高さを20mm高くして': '37cb38594ee9ab43',
  '直径を1cm小さく': '015de991b0279209',
  'もう少し高く': 'b19a8053e456652b',
  'かなり小さく': '095b772b44feecd0',
  '模様の深さを5mmに': '58e2194e7f934f2f',
  '模様をもっと深く': 'df07b00d969e594f',
  '直径15cmの鉢が入る鉢カバー': '9fd5e06b4cdd0ab7',
  'この鉢に合う受け皿を作って': '3636eb192d639b1d',
  'シンプルにして': '1f606f0da696b1b3',
  'ストレートな縦縞に': '156a254c9dd87191',
  'PETGでセージ色に': '920665863ff08105',
  '角を丸く': '6d31ad0103313137',
  'ベランダに置きたい': 'f2bbe57d5f3310c1',
  '直径500mmの鉢カバー': '67e4b8c01c634c86',
  'こんにちは': 'f2bbe57d5f3310c1',
  '保存して': 'f2bbe57d5f3310c1',
  '正方形のトレー': 'db3ce191a659686b',
  '肉厚0.1mm': '396df58b18a88de5',
  '全部最大にして': 'f2bbe57d5f3310c1',
  '箱型にして': '4cbb116076542ae8',
  '角ばらせて': 'bdbbd514599c95af',
  '陶器のような高級感のある 6 号鉢カバー': '9e6af0f724395d0b',
  '仕切りのあるデスク収納': '75f10abff913aba0',
  '左右非対称の有機的な花瓶': 'a96f1abf62fe09e7',
  '仕切りのあるデスク収納を作って': 'fd2b96a38ce8434a',
  '持ち手をつけて、高さを 70mm に': '99f454c1ab1b004a',
  'この写真のような花瓶を作って': '027d5442d85cbe2a',
  '細かい波模様の収納': 'cab6e5dc7610edfe',
  '花瓶を作って、仕切りも追加': '0d5ec8cbfca6cc39',
  '上部を少し絞って': '458822fdfe2c4400',
  '6号鉢が入る鉢カバーを作って。模様なし': '25899b1a4397f5b2',
  '外寸が幅200mm、奥行100mm、高さ60mmのデスク収納を作って。仕切りは3列': 'f1f5b92ea974d6ec',
  '左右非対称の花瓶を作って。高さ200mm': '855f04f90157293b',
  '手のひらに乗る、渦を巻く波のような抽象彫刻のオーナメント': 'f2bbe57d5f3310c1',
  'この写真の形に近い花瓶を作って': '027d5442d85cbe2a',
  '幅240mm、奥行120mm、高さ70mmのデスク収納を作って。4×2に仕切って': 'b6dc0fd6c15b2779',
  '幅180mm、奥行120mm、高さ24mmの、ゆらぎのある有機的なトレーを作って': 'fecc8961b15b6f7e',
  'ダイヤ模様の花瓶を作って。高さ180mm': '0497b78ab5f58594',
  '高さを80mmに、仕切りの厚さを2mmに': '50daefeb2df242b7',
  '奥行を140mmに': '5c838eea5363b575',
  '高さを150mmに、直径を100mmに': 'bab56595226c5f7e',
  '6号鉢が入るように': '7afaf2488898443f',
  '6号鉢が入る鉢カバーを作って': '25899b1a4397f5b2',
  'ボックス型の鉢カバーを作って': '53024f2a219517c9',
  'ショーケースのような鉢カバーを作って': '53024f2a219517c9',
  'ショーケースのような花瓶を作って': '027d5442d85cbe2a',
  'ケースに入る大きさにして': 'f2bbe57d5f3310c1',
  'ショーケースに飾る': 'f2bbe57d5f3310c1',
  'ボックス型にして': 'f2bbe57d5f3310c1',
  '高さを120mmに。ケースに入るように': '535e85f6f8885b73',
  '名刺が入るボックスくらいの大きさで高さを50mmに': 'e6c1df0a3df5101a',
  'ケースに入る大きさのトレーを作って': '6133f9e2dedbfdaf',
  'ケースの中に入れる小物入れを作って': '3be2f5a656582e4a',
  'ボックスみたいな形で高さ100mm': '178250c5814836e0',
  'スタンドに置くので高さを100mmに': '178250c5814836e0',
  '花台（スタンド）に載せるので高さを100mmに': '178250c5814836e0',
  'スタンドに載せる': 'f2bbe57d5f3310c1',
  '幅120mmに。立てかけられるように': '8d9a8ff49ee2a02e',
  '立てかけられるトレーを作って': '6133f9e2dedbfdaf',
  'スタンドライトの下に置くトレー': 'e075f835de4df069',
  '鉢カバーを作って。ブックスタンド風': '53024f2a219517c9',
  'デスク収納。スタンド付き': '75f10abff913aba0',
  'スタンドに載せる鉢を作って': '9983211d44e96c4e',
  'スタンダードな形の鉢カバーを作って': '53024f2a219517c9',
  '高さ120mm。スタンダードな形で': '535e85f6f8885b73',
  'スマホを置くトレーを作って': '6133f9e2dedbfdaf',
  'ペン立て': '75f10abff913aba0',
  '鉢カバーの高さを100mmに': '54068e16ad613a15',
  'ケースの高さを50mmに': '9c496268fab19fe2',
  '内径150mm': 'a632f74820751e6a',
  '内径150mmにして': 'a632f74820751e6a',
  '内径150mm、高さ120mmにして': 'adbacd2d3d394a8c',
  '内径150mmの鉢カバーを作って': 'f3eab53747d6126c',
  '内寸は変えずに、高さを120mmに': '535e85f6f8885b73',
  '内寸はそのままで幅を150mmに': '36085b62986e1940',
  '内寸は気にしないので白にして': '82aa8c476e04b3af',
  '内側の寸法は気にしない、青にして': '78c4fe294d80c518',
  '内寸を20%大きく': 'fbb13f54ed639232',
  'スタンドは作らなくていいので、高さを100mmに': '178250c5814836e0',
  'スタンドを作るのではなく、トレーを作って': '6133f9e2dedbfdaf',
  'スタンドは不要': 'f2bbe57d5f3310c1',
  'ケースを作って': 'e3b0c44298fc1c14',
  '名刺ケース': 'e85877552b00ceb2',
  'ティッシュボックスを作って': 'e3b0c44298fc1c14',
  'ペンケースを作って': 'e3b0c44298fc1c14',
  '6号鉢が入るケースを作って': 'e3b0c44298fc1c14',
  'スマホスタンドを作って': 'e3b0c44298fc1c14',
  'スマホケースを作って': 'e3b0c44298fc1c14',
  'タブレットを立てかけるスタンドを作って。幅120mm': 'e3b0c44298fc1c14',
  'ペンスタンドを作って': 'e3b0c44298fc1c14',
  '内寸が幅80mm、奥行60mm、高さ40mmのケースを作って': 'e3b0c44298fc1c14',
  '内寸を幅100mmに': 'e3b0c44298fc1c14',
  '内寸 幅100mm': 'e3b0c44298fc1c14',
  '内寸の幅を100mmに': 'e3b0c44298fc1c14',
  '箱を作って': 'e3b0c44298fc1c14',
  '蓋つきの箱を作って': 'e3b0c44298fc1c14',
  '小物を入れる箱がほしい': 'e3b0c44298fc1c14',
  '箱に入る大きさにして': 'f2bbe57d5f3310c1',
  '貯金箱を作って': 'f2bbe57d5f3310c1',
  '重箱みたいに角ばらせて': 'bdbbd514599c95af',
  '高さを100mmに。箱の中に置く': '178250c5814836e0',
};

test('差分試験: 作品 × 指示文の結果（振り分け・プラン・適用後の設計）が main c3ae8ae と同じ（意図して変えた組み合わせを除く）', async () => {
  await loadKernel();
  assert.equal(works.length, 27);
  assert.deepEqual(Object.keys(MAIN), PROMPTS, '指示文の一覧と main の値が対応している');
  const actual = parityDigests(modules, works);
  const changed = PROMPTS.filter((prompt) => actual[prompt] !== MAIN[prompt]);
  assert.deepEqual(changed, [], `main と結果が変わった指示文: ${changed.join(' / ')}`);
});

test('差分試験: 意図して変えた組み合わせは一覧に理由つきで載っていて、代表の組み合わせで実際に結果が変わる', async () => {
  await loadKernel();
  for (const [prompt, prefixes, reason] of INTENDED) {
    assert.ok(PROMPTS.includes(prompt), prompt);
    assert.ok(reason.length > 0, `${prompt}: 理由`);
    assert.ok(works.some(([id]) => prefixes.some((prefix) => id.startsWith(prefix))), `${prompt}: 対象の作品がある`);
  }
  // 代表の組み合わせで、新しい挙動になっていること（main の値は各行の注記）
  const result = (prompt, id) => outcome(modules, prompt, structuredClone(works.find(([work]) => work === id)[1]));
  assert.equal(isIntended('ケースを作って', 'none'), true);
  assert.equal(result('ケースを作って', 'none').plan.start, 'case'); // main: 旧形式の鉢カバー
  assert.equal(result('スマホスタンドを作って', 'sample:pebble').refused, true); // main: 何も変えない（結び付けられない）
  assert.equal(result('内径150mmにして', 'sample:spiral').spec.parts[0].form.width, 161); // main: 150（旧形式の作品では main も 161）
  assert.equal(result('内径150mmにして', 'v1:planter').spec.params.diameter, 161);
  // 意図した組み合わせ以外は、作品ごとに見ても同じ指紋の関数で測っている（指示文単位の指紋の内訳）
  assert.equal(typeof outcomeDigest(modules, 'ボックス型にして', null), 'string');
});

test('差分試験の対象: 修飾としての「ケース」「ボックス」「スタンド」は、作品を捨てず、旧形式の作品を変換せず、作品なしでは main と同じ鉢カバーを作る', () => {
  const modifiers = ['ケースに入る大きさにして', 'ショーケースに飾る', 'ボックス型にして', '高さを120mmに。ケースに入るように', '名刺が入るボックスくらいの大きさで高さを50mmに',
    'スタンドに置くので高さを100mmに', 'スタンドに載せる', 'ケースの高さを50mmに'];
  for (const [id, spec] of works) {
    if (id === 'none') continue;
    for (const prompt of modifiers) {
      const r = respond(prompt, structuredClone(spec));
      assert.equal(r.plan?.start ?? 'current', 'current', `${id} / ${prompt}: いまの作品を変える（作り直さない）`);
      assert.equal(r.spec.version, spec.version, `${id} / ${prompt}: 旧形式の作品を設計モデルへ変換しない`);
    }
  }
  for (const prompt of ['ボックス型の鉢カバーを作って', 'ショーケースのような鉢カバーを作って', 'スタンドに置くので高さを100mmに', '鉢カバーを作って。ブックスタンド風']) {
    const r = respond(prompt, null);
    assert.deepEqual([r.changed, r.spec.version, r.spec.type], [true, 1, 'planter'], `${prompt}: 作品なしでは旧形式の鉢カバー（main と同じ）`);
  }
});
