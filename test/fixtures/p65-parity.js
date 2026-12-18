// Phase 6.5 の変更（ケース・内寸・作れない物を断る）が、これまで通っていた指示の結果を変えていないことを確かめる差分試験の入力。
// 作品 × 指示文の組ごとに、モックの結果（旧形式／設計モデルのどちらで扱ったか・プラン・適用後の設計）の指紋を取る。
// 同じ関数を main c3ae8ae のコードにも当てて測った値を test/p65-parity.test.js に書き込んである（測り直しの手順も同じ試験の冒頭）。
// モジュールは引数で受ける（main のコードを一時ディレクトリに展開して、同じ関数で測れるようにするため）。
import { createHash } from 'node:crypto';

/** 指示文の一覧: 既存の試験・指示例・ベンチマークの文と、レビューで見つかった誤爆の例。 */
export const PROMPTS = [
  // 既存の試験（assistant / interpret / model）の指示
  '陶器のような高級感のある6号鉢カバーを作って。', '上部を少し絞って、下部を膨らませて。', '縦のリブを滑らかな曲線にして。',
  'デザインは維持したまま、サイズを20%小さくして。', '受け皿と本体を別部品にして。', '左右非対称の有機的な花瓶にして。',
  'デスク用のトレーに仕切りを追加して。', '蓋をつけて名前を刻印して', '高さを 70mm にして、ねじ式の蓋もつけて', 'いい感じにして',
  '排水穴を9個、穴の直径を20mmに', '高さを150mmに', '受け皿を作って', '花瓶を作って', '高さを 12.5cm に', '肉厚を 1.8mm に',
  '高さを12.5cmに、肉厚を1.8mmに。幅を 9.5 cm に,奥行きを 8.0cm に', '受け皿を追加、受け皿の高さを20mmに', '受け皿を削除、受け皿の高さを20mmに',
  '受け皿の直径を200mmに', '仕切りの厚さを20%厚く', 'サイズを20%大きく', '高さを1.2倍に', '幅を 1.2 倍に、高さは 0.5 倍に',
  '持ち手を追加して、持ち手の幅を 4cm、持ち手の深さを 12mm に、高さを150mmに', '仕切りの高さを60%に', '排水穴を追加、排水穴の数を3つに',
  '高さを半分に', '脚の高さを5mmに', '鉢の高さを150mmに', '本体の幅を180mmに', '鉢カバーを作って', 'ペントレーがほしい', '鉢の受け皿を作って',
  '何か作って', '直径18cm、高さ150mm、肉厚3mmの鉢カバー', '幅200 奥行き90 高さ22のトレー', '200x90x22のペントレー', 'リブを40本、ねじれを-30度に',
  '高さを20mm高くして', '直径を1cm小さく', 'もう少し高く', 'かなり小さく', '模様の深さを5mmに', '模様をもっと深く', '直径15cmの鉢が入る鉢カバー',
  'この鉢に合う受け皿を作って', 'シンプルにして', 'ストレートな縦縞に', 'PETGでセージ色に', '角を丸く', 'ベランダに置きたい', '直径500mmの鉢カバー',
  'こんにちは', '保存して', '正方形のトレー', '肉厚0.1mm', '全部最大にして', '箱型にして', '角ばらせて',
  // 画面の指示例・ベンチマーク（B1〜B5、C1・C2・C5）
  '陶器のような高級感のある 6 号鉢カバー', '仕切りのあるデスク収納', '左右非対称の有機的な花瓶', '仕切りのあるデスク収納を作って',
  '持ち手をつけて、高さを 70mm に', 'この写真のような花瓶を作って', '細かい波模様の収納', '花瓶を作って、仕切りも追加', '上部を少し絞って',
  '6号鉢が入る鉢カバーを作って。模様なし', '外寸が幅200mm、奥行100mm、高さ60mmのデスク収納を作って。仕切りは3列', '左右非対称の花瓶を作って。高さ200mm',
  '手のひらに乗る、渦を巻く波のような抽象彫刻のオーナメント', 'この写真の形に近い花瓶を作って', '幅240mm、奥行120mm、高さ70mmのデスク収納を作って。4×2に仕切って',
  '幅180mm、奥行120mm、高さ24mmの、ゆらぎのある有機的なトレーを作って', 'ダイヤ模様の花瓶を作って。高さ180mm', '高さを80mmに、仕切りの厚さを2mmに',
  '奥行を140mmに', '高さを150mmに、直径を100mmに', '6号鉢が入るように', '6号鉢が入る鉢カバーを作って',
  // 誤爆の例（「ケース」「ボックス」「スタンド」が修飾として出てくる文。main と同じ結果になること）
  'ボックス型の鉢カバーを作って', 'ショーケースのような鉢カバーを作って', 'ショーケースのような花瓶を作って', 'ケースに入る大きさにして', 'ショーケースに飾る',
  'ボックス型にして', '高さを120mmに。ケースに入るように', '名刺が入るボックスくらいの大きさで高さを50mmに', 'ケースに入る大きさのトレーを作って',
  'ケースの中に入れる小物入れを作って', 'ボックスみたいな形で高さ100mm', 'スタンドに置くので高さを100mmに', '花台（スタンド）に載せるので高さを100mmに', 'スタンドに載せる',
  '幅120mmに。立てかけられるように', '立てかけられるトレーを作って', 'スタンドライトの下に置くトレー', '鉢カバーを作って。ブックスタンド風',
  'デスク収納。スタンド付き', 'スタンドに載せる鉢を作って', 'スタンダードな形の鉢カバーを作って', '高さ120mm。スタンダードな形で', 'スマホを置くトレーを作って',
  'ペン立て', '鉢カバーの高さを100mmに', 'ケースの高さを50mmに',
  // 内径（旧形式の解釈器と同じ読み方）
  '内径150mm', '内径150mmにして', '内径150mm、高さ120mmにして', '内径150mmの鉢カバーを作って',
  // 内寸の語が「保つ・問わない」話として出てくる文と、作れない物を「作らない・要らない」と言う文（2 回目のレビューの例。main と同じ結果になること）
  '内寸は変えずに、高さを120mmに', '内寸はそのままで幅を150mmに', '内寸は気にしないので白にして', '内側の寸法は気にしない、青にして', '内寸を20%大きく',
  'スタンドは作らなくていいので、高さを100mmに', 'スタンドを作るのではなく、トレーを作って', 'スタンドは不要',
  // 意図して変えた組み合わせ（下の INTENDED）を含む文
  'ケースを作って', '名刺ケース', 'ティッシュボックスを作って', 'ペンケースを作って', '6号鉢が入るケースを作って', 'スマホスタンドを作って', 'スマホケースを作って',
  'タブレットを立てかけるスタンドを作って。幅120mm', 'ペンスタンドを作って', '内寸が幅80mm、奥行60mm、高さ40mmのケースを作って', '内寸を幅100mmに', '内寸 幅100mm',
  '内寸の幅を100mmに', '箱を作って', '蓋つきの箱を作って', '小物を入れる箱がほしい',
  // 「箱」が修飾・別の物として出てくる文（main と同じ結果になること）
  '箱に入る大きさにして', '貯金箱を作って', '重箱みたいに角ばらせて', '高さを100mmに。箱の中に置く',
];

/**
 * 意図して main と結果を変えた組み合わせ。works は作品の id の前方一致（'' はすべての作品）。理由は docs/benchmark.md 8 章と同じ。
 * ここに無い組み合わせは、すべて main と同じ結果でなければならない。
 */
export const INTENDED = [
  ['ケースを作って', [''], 'ケースの作成を明示（main は旧形式の解釈器へ回り、作品なしでは鉢カバーを黙って作る・作品ありでは何も変えない）'],
  ['名刺ケース', ['none'], '作品なしでケースを名指し（main は鉢カバーを黙って作る）'],
  ['ティッシュボックスを作って', [''], 'ボックスの作成を明示（main は鉢カバーを作る・作品ありでは何も変えない）'],
  ['ペンケースを作って', [''], 'ケースの作成を明示（同上）'],
  ['6号鉢が入るケースを作って', [''], 'ケースの作成を明示（main は鉢カバーを作る）。口から 6 号鉢が入る鉢カバーの式で外寸を決める'],
  ['スマホスタンドを作って', [''], 'スタンドは器の語彙で作れないので断る（main は鉢カバーを作る・作品ありでは旧形式で何も変えないか、設計モデルで何も変えない）'],
  ['スマホケースを作って', [''], '機器に沿わせるケースは作れないので断る（同上）'],
  ['タブレットを立てかけるスタンドを作って。幅120mm', [''], 'スタンドが主語なので断る（main は幅 120mm の鉢カバー・トレーなどを作る／変える）'],
  ['ペンスタンドを作って', [''], 'ペン立てと同じデスク収納として作る（main は鉢カバーを作る・作品ありでは何も変えない）'],
  ['内寸が幅80mm、奥行60mm、高さ40mmのケースを作って', [''], '固定課題 C3。ケースの作成と内寸の読み替え'],
  ['ケースの高さを50mmに', ['none'], '作品なしでケースを名指し（main は高さ 50mm の鉢カバーを作る）。作品があるときは作り直さない（main と同じ）'],
  ['箱を作って', [''], '箱の作成を明示。ケース（蓋なしの箱）を作る（main は作品なしでは鉢カバーを黙って作る・作品ありでは何も変えない）'],
  ['蓋つきの箱を作って', [''], '同上。蓋は未対応として返す（main は蓋に触れずに鉢カバーを作る）'],
  ['小物を入れる箱がほしい', [''], '同上'],
  ['内寸を幅100mmに', [''], '内寸の明示。中に入る直方体の寸法として外寸に直す（main は外寸 100mm にする）'],
  ['内寸 幅100mm', [''], '同上'],
  ['内寸の幅を100mmに', [''], '同上'],
  ['内径150mm', ['sample:', 'archetype:', 'box:'], '設計モデルでも「内径」を旧形式と同じく内側の直径として読む（main は外寸 150mm。旧形式は main でも 161mm）'],
  ['内径150mmにして', ['sample:', 'archetype:', 'box:'], '同上'],
  ['内径150mm、高さ120mmにして', ['sample:', 'archetype:', 'box:'], '同上（高さは外寸のまま 120mm。旧形式と同じ）'],
  ['内径150mmの鉢カバーを作って', ['sample:', 'archetype:', 'box:'], '同上（作品なし・旧形式の作品では、main も旧形式の解釈器で 161mm にする）'],
];

export const isIntended = (prompt, workId) => INTENDED.some(([text, works]) => text === prompt && works.some((prefix) => workId.startsWith(prefix)));

/** 試す作品: 作品なし／旧形式（version 1）の既定とプリセット／version 2 のサンプル 6 件と原型 6 件／角ばった鉢カバー（ケースと判定される形）。 */
export function parityWorks({ SHAPES, defaultSpec, SAMPLES, ARCHETYPES }) {
  const works = [['none', null]];
  for (const type of Object.keys(SHAPES)) {
    works.push([`v1:${type}`, defaultSpec(type)]);
    for (const preset of SHAPES[type].presets) works.push([`v1:${type}:${preset.id}`, { ...defaultSpec(type), params: { ...defaultSpec(type).params, ...preset.params } }]);
  }
  for (const { id, model } of SAMPLES) works.push([`sample:${id}`, model]);
  for (const id of ['planter', 'pot', 'vase', 'tray', 'organizer', 'pot-set']) works.push([`archetype:${id}`, ARCHETYPES.find((archetype) => archetype.id === id).model]);
  // main では「鉢カバー」、この変更後は「ケース」と判定される形（角ばり 1・輪郭一定・ゆらぎなし）。種類名の判定が指示の解釈を変えないことを見る。
  const boxy = (model) => {
    const copy = structuredClone(model);
    Object.assign(copy.parts[0].form, { squareness: 1, squarenessTop: 1, organic: 0, leanX: 0, leanY: 0, twist: 0 });
    copy.parts[0].profile = [{ at: 0, scale: 1 }, { at: 1, scale: 1 }];
    return copy;
  };
  works.push(['box:spiral', boxy(SAMPLES.find((sample) => sample.id === 'spiral').model)]);
  works.push(['box:planter', boxy(ARCHETYPES.find((archetype) => archetype.id === 'planter').model)]);
  return works;
}

/**
 * respond（shared/assistant.js）と同じ振り分けで、指示の結果を返す。形が成立するかの検査（checkDesign）は省く:
 * 適用後の設計が同じなら、検査の結果も同じ（検査のコードはこの変更で変えていない）ため。断る指示は「何も変えない」。
 */
export function outcome({ usesModel, interpret, planFromPrompt, applyPlan, archetypes }, prompt, current) {
  if (!usesModel(prompt, current)) {
    const result = interpret(prompt, current);
    return { route: 'legacy', changed: result.changed, spec: result.spec };
  }
  const { plan, refused } = planFromPrompt(prompt, current, archetypes);
  if (refused) return { route: 'model', refused: true, changed: false, spec: current };
  const applied = applyPlan(current, plan);
  return { route: 'model', plan, ok: applied.ok, changed: applied.ok && (applied.created || applied.changes.length > 0), spec: applied.ok ? applied.spec : current };
}

/** 指示文ごとの指紋: 意図して変えた組み合わせを除いた、すべての作品の結果の SHA-256（先頭 16 桁）。 */
export function parityDigests(modules, works) {
  const out = {};
  for (const prompt of PROMPTS) {
    const hash = createHash('sha256');
    for (const [id, spec] of works) {
      if (isIntended(prompt, id)) continue;
      hash.update(`${id}\n${JSON.stringify(outcome(modules, prompt, spec === null ? null : structuredClone(spec)))}\n`);
    }
    out[prompt] = hash.digest('hex').slice(0, 16);
  }
  return out;
}

/** 作品ごとの結果の指紋（差分が出たときに、どの作品で変わったかを示すため）。 */
export function outcomeDigest(modules, prompt, spec) {
  return createHash('sha256').update(JSON.stringify(outcome(modules, prompt, spec === null ? null : structuredClone(spec)))).digest('hex').slice(0, 16);
}
