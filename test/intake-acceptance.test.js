// Phase 6.5「利用者ファイルの取込」の受入条件（結線前に確かめられる範囲）。合成の小さなメッシュを式から作り、
// いまある純関数（取込の確認 intake-frame.js・表示上限と要約 intake-gate.js）と、既存の経路（parseMesh → checkMesh → buildAsset →
// gatedReport → exportRefusal → encodeAssetMesh）を「つないだとき」に契約どおりになるかだけを見る。
// 単体の境界・bad_input の系統は test/intake-gate.test.js・test/intake-frame.test.js が持つ（ここでは二重に書かない）。
// 試験用のファイルは置かず、外部通信・実 API・鍵なし。15 万面を超える実メッシュは作らない（重い。別枝の試験の範囲）。
//
// 流れと、ここで固定すること:
//   流れ 1  利用者取込（単位確認済み）: STL・OBJ・GLB → 読む → 検査 → 表示上限 proceed → 確認 → 要約（外寸 mm・完全性の注意）→ 操作 → 組み立て → 関門 → STL・GLB 書き出し → 読み戻して外寸が要約と一致
//   流れ 2  単位が未確認・不明: 要約は数字を出さず、関門も同じ向きで書き出しを拒否（単位の状態 4 通りの表）
//   流れ 3  離れた殻: 要約は注意つきで ok: true / 既存の関門は warn で通す。開いた殻・食い込む殻は要約が ok: true でも関門が拒否する
//   流れ 4  表示上限: displayGate の 4 通りと blocks、bad_input は破棄の指示でない。件数だけの要約は上限超過でも ok: true
//   流れ 5  改ざん・取り違え: 別の形・別の形式の確認結果は要約が bad_input
//
// ---------------------------------------------------------------------------------------------------------------------
// blocks（edit / confirm_save / export）と製品の操作の対応（結線時に決める。未決は「未決」と書く）
//   blocks の語   製品の操作（いまの server/gen/api.js の経路）                                   対応の状態
//   edit          PUT /api/gen/assets/:id/operations（操作の一覧の差し替え）                    未決（POST confirm の前処理・preview GET も止めるか）
//   confirm_save  POST /api/gen/assets/:id/confirm（確定）と POST /api/gen/assets/:id/save（作品・版の保存） 未決（confirm と save を 1 語で扱うか、別の語に分けるか）
//   export        GET /api/gen/assets/:id/model.stl と model.glb（書き出し。依頼文の export?format=stl|glb に当たる）  対応は明確（両形式とも止める）
//   画面だけで止めても足りない: API を直接呼んでも同じ理由コードで拒否する必要がある（下の表）。
//   なお、表示上限を超えた生成出力の preview GET は、いまも preview_too_large（422）で止まる（server/gen/api.js）。
//
// 結線時に足す試験（試験にしない。いま確かめられない理由つき）
//   #  入力                                              期待                                                                      いま確かめられない理由
//   1  上限超過（面 150,001 か頂点 450,001）の利用者ファイルを取込 API へ送る
//                                                        拒否（display_limit_user 相当の理由コード）。資産・原本・費用記録を作らない    取込 API が無い。資産の作成・原本の保存の経路が未結線
//   2  上限超過の生成出力（受入済み）に対し PUT operations・POST confirm・POST save・GET model.stl・GET model.glb
//                                                        5 つすべて同じ理由コードで拒否。原本と費用記録は残り、表示不可・未確認を返す   生成ジョブへ displayGate が結線されていない（API は preview だけ止める）
//   3  加工（PUT operations）の結果が上限超過           加工結果を捨てる。直前の確定版の内容・版・SHA-256 が不変。同じ操作の再試行で課金しない  加工後の件数を displayGate に渡す結線が無い。確定版の SHA を読む経路は保存の結線後
//   4  画面を迂回して API を直接呼ぶ（curl 相当）           1〜3 と同じ結果（画面の無効化だけに頼らない）                                  1〜3 が未結線
//   5  取込確認の画面で利用者が確認するまで                資産を確定しない（確認前は confirmFrame を呼べず、unit 未選択のまま保存・書き出しが拒否される）  取込確認の画面と、確認結果を保存する資産の欄（frame の保存）が未結線。
//                                                        保存した frame を読み戻したときの validateFrame の照合も、保存の結線後
//   6  実際の端末（iPhone）で 15 万面級の表示が間に合うか  表示上限の根拠（端末で動く）                                               実機・実環境が要る（環境待ち。合成の件数では確かめられない）
//   7  壊れたファイル・途中で切れたファイルの取込          明確な破損は拒否。形式上正常な短いファイルは取込確認で面数・殻数・外寸・完全性の注意を示す  取込 API が無い（読み取り側の拒否は test/intake-corpus.test.js・intake-truncation.test.js）
//   8  単位 GLB の「m」照合（利用者取込）と、生成出力の GLB（換算しない）の取り違えが無い  生成経路で GLB を出さない・取り込まない向きが、結線後の資産の来歴（origin）で分かれること  資産の来歴の欄が未結線
// ---------------------------------------------------------------------------------------------------------------------
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { loadKernel } from '../shared/kernel.js';
import { toGlb, toStl } from '../shared/geometry/export.js';
import { checkMesh } from '../shared/mesh/check.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { selfIntersections } from '../shared/mesh/intersect.js';
import { buildAsset, encodeAssetMesh, exportRefusal, gatedReport } from '../shared/mesh/pipeline.js';
import { confirmFrame, frameOperations } from '../shared/mesh/intake-frame.js';
import { COMPLETENESS_NOTICE, DISPLAY_BLOCKS, DISPLAY_LIMITS, displayGate, intakeSummary } from '../shared/mesh/intake-gate.js';

before(() => loadKernel());

const printer = { name: 'test', build: [256, 256, 260], nozzle: 0.4 };
const CUBE_FACES = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
/** 最小の角 o、外寸 s の直方体（閉じていて外向き。mm）。 */
const box = (s, o = [0, 0, 0]) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((n, k) => o[k] + n * s[k])),
  f: CUBE_FACES.map((t) => [...t]),
});
const join = (...meshes) => {
  const v = [];
  const f = [];
  for (const m of meshes) {
    const base = v.length;
    v.push(...m.v.map((p) => [...p]));
    f.push(...m.f.map((t) => t.map((i) => i + base)));
  }
  return { v, f };
};
/** 形式ごとのバイト列。GLB は toGlb（m・Y 上）、STL は toStl（mm）、OBJ は 1 始まりの面の文字列。mesh は mm の座標。scale は書き出す数値にかける倍率（単位を変えた書き方）。 */
function write(mesh, format, scale = 1) {
  const scaled = { v: mesh.v.map((p) => p.map((n) => n * scale)), f: mesh.f };
  if (format === 'stl') return new Uint8Array(toStl(scaled));
  if (format === 'glb') return new Uint8Array(toGlb(scaled)); // toGlb は mm を m に直して書く。scale は 1 のまま使う
  if (format === 'obj') return new TextEncoder().encode(`${scaled.v.map((p) => `v ${p.join(' ')}`).join('\n')}\n${scaled.f.map((t) => `f ${t.map((i) => i + 1).join(' ')}`).join('\n')}\n`);
  throw new Error(format);
}
const near = (actual, expected, tolerance, label = '') => assert.ok(Math.abs(actual - expected) <= tolerance, `${label} ${actual} ≠ ${expected} (±${tolerance})`);
const nearAll = (actual, expected, tolerance, label) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((n, k) => near(n, expected[k], tolerance, `${label}[${k}]`));
};

/** 取込確認までの流れの前半: バイト列 → 読む → 検査 → 件数の関門。 */
function receive(bytes) {
  const parsed = parseMesh(bytes);
  const check = checkMesh(parsed.mesh);
  const gate = displayGate({ triangles: check.triangles, vertices: check.vertices, origin: 'user', stage: 'intake' });
  return { parsed, check, gate };
}
/** 要約に渡す欄を、読み取り・検査の結果から作る（結線する側が書く組み立てと同じもの）。 */
const summaryInput = ({ parsed, check }, frame) => ({
  format: parsed.format,
  triangles: check.triangles,
  vertices: check.vertices,
  components: check.components,
  bounds: { min: check.min, max: check.max },
  warnings: parsed.notes,
  ...(frame === undefined ? {} : { frame }),
});
const actualOf = ({ parsed, check }) => ({ format: parsed.format, size: check.dimensions });
/** 確認 → 操作 → 組み立て → 関門。操作は frameOperations（記録を実物と照合して作り直したもの）から取る。 */
function pipeline(received, frame, asset = { color: '#cccccc', name: 'intake' }) {
  const ops = frame?.ok === true ? frameOperations(frame.frame, actualOf(received)) : { ok: true, operations: [] };
  assert.equal(ops.ok, true);
  const built = buildAsset(received.parsed.mesh, { ...asset, operations: [...ops.operations] }, printer);
  assert.equal(built.rejected, undefined, `組み立てられない: ${built.rejected}`);
  // 閉じた形には自己交差の検査の結果が要る（無ければ gatedReport が拒否側に倒す）
  const report = gatedReport(built.report, built.report.check.watertight ? selfIntersections(built.mesh) : undefined);
  return { built, report, refusal: exportRefusal(report), asset: { ...asset, operations: [...ops.operations] } };
}
const dimsOf = (buffer, format) => {
  const parsed = parseMesh(new Uint8Array(buffer));
  assert.equal(parsed.format, format);
  return checkMesh(parsed.mesh).dimensions;
};

// ------------------------------------------------------------------------------------------------ 流れ 1

test('流れ 1: 取込（単位確認済み）— STL・OBJ・GLB を、確認→要約→組み立て→関門→STL/GLB 書き出しまで通し、読み戻した外寸が要約と一致する', () => {
  const cases = [
    { name: 'STL（mm）', format: 'stl', scale: 1, unit: 'mm', raw: [40, 20, 10] },
    { name: 'OBJ（mm）', format: 'obj', scale: 1, unit: 'mm', raw: [40, 20, 10] },
    { name: 'STL（cm で書かれた 4×2×1）', format: 'stl', scale: 0.1, unit: 'cm', raw: [4, 2, 1] },
    // GLB は m で書かれる（toGlb が mm を m に直す）。単位の確認も m
    { name: 'GLB（m）', format: 'glb', scale: 1, unit: 'm', raw: [0.04, 0.02, 0.01] },
  ];
  for (const c of cases) {
    const received = receive(write(box([40, 20, 10]), c.format, c.scale));
    assert.equal(received.parsed.format, c.format, c.name);
    // 読み取り後の数値（単位なし）は、書かれた数値のまま。GLB の m（0.04×0.02×0.01）は、mm で読むと 0.04 mm の形になる
    nearAll(received.check.dimensions, c.raw, 1e-6, `${c.name} 読み取り後の外寸`);
    assert.equal(received.check.watertight, true, c.name);
    assert.equal(received.gate.action, 'proceed', c.name);
    assert.deepEqual(received.gate.blocks, [], c.name);

    // 単位を選ぶ前: 候補は並ぶが選択済みではなく、操作は無い（大きさは未定）
    const frame = confirmFrame({ format: c.format, size: received.check.dimensions, unit: c.unit, up: '+z', confirmed: true });
    assert.equal(frame.ok, true, `${c.name}: ${frame.code}`);
    assert.equal(frame.frame.unit, c.unit);

    const summary = intakeSummary(summaryInput(received, frame));
    assert.equal(summary.ok, true, c.name);
    assert.equal(summary.code, 'unit_confirmed');
    assert.equal(summary.unitAllowsExport, true);
    assert.equal(summary.requiresConfirmation, true, '確認するまで進めない');
    nearAll(summary.size, [40, 20, 10], 0.01, `${c.name} 要約の外寸 mm`);
    assert.ok(summary.lines.some((line) => line === '外寸: 40.0 × 20.0 × 10.0 mm'), `${c.name}: ${summary.lines.join(' / ')}`);
    assert.ok(summary.notices.includes(COMPLETENESS_NOTICE), `${c.name}: 完全性の注意を必ず示す`);
    assert.equal(summary.completeness, 'not_guaranteed');
    assert.deepEqual(summary.counts, { triangles: 12, vertices: 8, components: 1 });

    const done = pipeline(received, frame);
    assert.equal(done.report.sized, true, c.name);
    assert.deepEqual(done.report.blocking, [], c.name);
    assert.equal(done.refusal, null, `${c.name}: 書き出せる`);
    assert.equal(done.report.check.watertight, true);

    // STL・GLB の両方が書き出せ、読み戻した外寸（GLB は m を mm へ）が要約の size と一致する（float32 の丸め以内）
    const stl = encodeAssetMesh(done.asset, done.built.mesh, 'stl');
    const glb = encodeAssetMesh(done.asset, done.built.mesh, 'glb');
    assert.ok(stl.byteLength > 84 && glb.byteLength > 12, c.name);
    nearAll(dimsOf(stl, 'stl'), summary.size, 0.01, `${c.name} STL 読み戻し`);
    nearAll(dimsOf(glb, 'glb').map((n) => n * 1000), summary.size, 0.01, `${c.name} GLB 読み戻し（m→mm）`);
    // 元のメッシュは変えない（取込のバイト列から読んだ数値のまま）
    nearAll(checkMesh(received.parsed.mesh).dimensions, c.raw, 1e-6, `${c.name} 元のメッシュ`);
  }
});

test('流れ 1: 上の向きを変える確認（+x を上）でも、要約の外寸と書き出した外寸が一致する。0.1 mm の丸めでずれる形も、要約が実際のずれを示す', () => {
  // 向き: 40×20×10 を +x が上になるよう置き直す
  const received = receive(write(box([40, 20, 10]), 'stl'));
  const frame = confirmFrame({ format: 'stl', size: received.check.dimensions, unit: 'mm', up: '+x', confirmed: true });
  assert.equal(frame.ok, true);
  assert.deepEqual(frame.operations, [{ op: 'orient', up: '+x' }, { op: 'scale', axis: 'longest', to: 40 }]);
  const summary = intakeSummary(summaryInput(received, frame));
  assert.equal(summary.ok, true);
  const done = pipeline(received, frame);
  assert.equal(done.refusal, null);
  const exported = dimsOf(encodeAssetMesh(done.asset, done.built.mesh, 'stl'), 'stl');
  nearAll(exported, summary.size, 0.01, '向きを変えた外寸');
  assert.notDeepEqual(summary.size.map(Math.round), [40, 20, 10], '置き直したので外寸の並びが変わっている');
  assert.deepEqual([...summary.size].sort((a, b) => b - a).map(Math.round), [40, 20, 10], '大きさそのものは変わらない');

  // 丸め: 25.44×12×8 mm の最長辺は 0.1 mm へ丸められ（25.4）、全体が比でずれる。要約の外寸は丸め後の値（実際に書き出す大きさ）
  const odd = receive(write(box([25.44, 12, 8]), 'stl'));
  const oddFrame = confirmFrame({ format: 'stl', size: odd.check.dimensions, unit: 'mm', up: '+z', confirmed: true });
  assert.equal(oddFrame.ok, true);
  assert.ok(oddFrame.frame.scale.roundingMm !== 0 && oddFrame.frame.scale.to === 25.4);
  const oddSummary = intakeSummary(summaryInput(odd, oddFrame));
  const oddDone = pipeline(odd, oddFrame);
  assert.equal(oddDone.refusal, null);
  nearAll(dimsOf(encodeAssetMesh(oddDone.asset, oddDone.built.mesh, 'stl'), 'stl'), oddSummary.size, 0.01, '丸めたあとの外寸');
  assert.ok(oddSummary.size[0] < 25.44, '丸め前（25.44）ではなく、実際に書き出す外寸を示す');
});

// ------------------------------------------------------------------------------------------------ 流れ 2

test('流れ 2: 単位が未確認・不明 — 要約は寸法の数字を出さず、操作なしの組み立ては unsized で拒否され、STL・GLB のどちらも作らない', () => {
  for (const format of ['stl', 'obj', 'glb']) {
    const received = receive(write(box([40, 20, 10]), format));
    const size = received.check.dimensions;
    for (const [label, frame] of [
      ['未指定（null）', null],
      ['未確認（confirmed が偽）', confirmFrame({ format, size, unit: format === 'glb' ? 'm' : 'mm', up: '+z', confirmed: false })],
      ['単位が不明（unit が無い）', confirmFrame({ format, size, up: '+z', confirmed: true })],
      ['「分からない」で大きさの指定なし', confirmFrame({ format, size, unit: 'unknown', up: '+z', confirmed: true })],
    ]) {
      const summary = intakeSummary(summaryInput(received, frame));
      assert.equal(summary.ok, true, `${format} ${label}`);
      assert.equal(summary.size, null, `${format} ${label}: 外寸を出さない`);
      assert.equal(summary.unitAllowsExport, false, `${format} ${label}`);
      const shown = [...summary.lines, ...summary.notices].join('\n');
      assert.ok(!/\d\s*mm|×/.test(shown), `${format} ${label}: mm の数字・寸法の並びを出さない: ${shown}`);
      assert.ok(!/\b0\.04\b|\b40\b/.test(summary.lines[2]), `${format} ${label}: 外寸の行に数字なし`);

      // 操作なしで組み立てる → 大きさが未定で書き出しを拒否
      const done = pipeline(received, frame);
      assert.equal(done.report.sized, false);
      assert.deepEqual(done.report.blocking, ['unsized'], `${format} ${label}`);
      assert.equal(done.report.exportable, false);
      assert.ok(done.refusal, `${format} ${label}: 拒否する`);
      assert.deepEqual(done.refusal.blocking, ['unsized']);
      // 拒否されたものはエンコードしない（関門を通った形にだけ使う契約）。呼び出し側が関門を飛ばさないことは、結線時の試験（上の表の 2・4）
    }
  }
});

test('流れ 2: 単位の状態 4 通り（confirmed / size_specified / unconfirmed / unknown）で、要約の unitAllowsExport と既存の関門の判定は同じ向き', () => {
  const rows = [];
  const received = receive(write(box([40, 20, 10]), 'stl'));
  const size = received.check.dimensions;
  const states = [
    { state: 'confirmed', code: 'unit_confirmed', frame: confirmFrame({ format: 'stl', size, unit: 'mm', up: '+z', confirmed: true }), allows: true },
    { state: 'size_specified', code: 'size_specified', frame: confirmFrame({ format: 'stl', size, unit: 'unknown', longestMm: 60, up: '+z', confirmed: true }), allows: true },
    { state: 'unconfirmed', code: 'unit_unconfirmed', frame: confirmFrame({ format: 'stl', size, unit: 'mm', up: '+z', confirmed: false }), allows: false },
    { state: 'unknown', code: 'unit_unknown', frame: confirmFrame({ format: 'stl', size, up: '+z', confirmed: true }), allows: false },
  ];
  for (const s of states) {
    const summary = intakeSummary(summaryInput(received, s.frame));
    const done = pipeline(received, s.frame);
    const gateAllows = done.refusal === null;
    rows.push({ state: s.state, code: summary.code, unitAllowsExport: summary.unitAllowsExport, sizeShown: summary.size !== null, sized: done.report.sized, gateAllows });
    assert.equal(summary.code, s.code);
    assert.equal(summary.unit.state, s.state);
    assert.equal(summary.unitAllowsExport, s.allows, s.state);
    // 同じ向き: 要約が「出せない」と言うものを、関門が通さない（逆に、きれいな形で要約が「条件を満たす」と言うものを、関門も通す）
    assert.equal(gateAllows, summary.unitAllowsExport, `${s.state}: 要約と関門の向きが違う`);
    assert.equal(done.report.sized, summary.unitAllowsExport, `${s.state}: 「大きさが決まっている」も同じ`);
    assert.equal(summary.size !== null, summary.unitAllowsExport, `${s.state}: 外寸を出すのは条件を満たすときだけ`);
  }
  // 大きさの直接指定は、単位を決めない（unit は不明のまま）のに、大きさが決まる
  const direct = states.find((s) => s.state === 'size_specified');
  assert.equal(direct.frame.frame.unit, null);
  nearAll(intakeSummary(summaryInput(received, direct.frame)).size, [60, 30, 15], 0.01, '直接指定の外寸');
  assert.deepEqual(rows.map((r) => [r.state, r.gateAllows]), [['confirmed', true], ['size_specified', true], ['unconfirmed', false], ['unknown', false]]);
});

test('流れ 2: 形式の単位と違う（GLB を mm と答えた・STL の最長辺が範囲外になる単位を選んだ）確認は拒否され、要約は未確認として扱い、関門も通さない', () => {
  // GLB（0.04 m）を mm と答えると 0.04 mm の形になり、大きさの範囲（5〜1000 mm）の外。確認は成立しない
  const glb = receive(write(box([40, 20, 10]), 'glb'));
  const wrongUnit = confirmFrame({ format: 'glb', size: glb.check.dimensions, unit: 'mm', up: '+z', confirmed: true });
  assert.deepEqual(wrongUnit, { ok: false, code: 'out_of_range' });
  const summary = intakeSummary(summaryInput(glb, wrongUnit));
  assert.equal(summary.ok, true);
  assert.equal(summary.code, 'unit_unconfirmed');
  assert.equal(summary.unitAllowsExport, false);
  assert.equal(pipeline(glb, wrongUnit).refusal?.blocking[0], 'unsized');
  // STL（40×20×10）を m と答えると 40 m。範囲外
  const stl = receive(write(box([40, 20, 10]), 'stl'));
  const tooBig = confirmFrame({ format: 'stl', size: stl.check.dimensions, unit: 'm', up: '+z', confirmed: true });
  assert.deepEqual(tooBig, { ok: false, code: 'out_of_range' });
  assert.equal(intakeSummary(summaryInput(stl, tooBig)).unitAllowsExport, false);
});

// ------------------------------------------------------------------------------------------------ 流れ 3

test('流れ 3: 離れた 2 つの殻 — 要約は注意つきで確認を要求し、既存の検査は warn（components）で書き出しは通る。拒否しない', () => {
  const apart = join(box([10, 10, 10]), box([10, 10, 10], [30, 0, 0]));
  const received = receive(write(apart, 'stl'));
  assert.equal(received.check.components, 2);
  assert.equal(received.gate.action, 'proceed');
  const frame = confirmFrame({ format: 'stl', size: received.check.dimensions, unit: 'mm', up: '+z', confirmed: true });
  const summary = intakeSummary(summaryInput(received, frame));
  assert.equal(summary.ok, true);
  assert.equal(summary.requiresConfirmation, true);
  assert.equal(summary.counts.components, 2);
  assert.ok(summary.notices.some((text) => /つながっていない部品が 2 個/.test(text) && /印刷できることは保証しません/.test(text)), summary.notices.join(' / '));
  assert.ok(summary.notices.includes(COMPLETENESS_NOTICE));
  nearAll(summary.size, [40, 10, 10], 0.01, '離れた殻の外寸');

  const done = pipeline(received, frame);
  assert.deepEqual(done.report.issues.map((issue) => [issue.id, issue.level]), [['components', 'warn']]);
  assert.equal(done.report.level, 'warn');
  assert.equal(done.report.exportable, true);
  assert.equal(done.refusal, null, '離れた殻は拒否しない');
  assert.ok(encodeAssetMesh(done.asset, done.built.mesh, 'stl').byteLength > 84);
  assert.ok(encodeAssetMesh(done.asset, done.built.mesh, 'glb').byteLength > 12);
  // 殻の数は元のまま（勝手に直さない・捨てない）
  assert.equal(checkMesh(done.built.mesh).components, 2);
  assert.equal(done.built.mesh.f.length, 24);
});

test('流れ 3: 片方の殻を開く／もう片方に食い込ませる — 要約は ok: true を返すが、既存の関門が拒否する（要約の ok は「取り込める」ではない）', () => {
  // 開く: 2 つ目の直方体の底の 2 面を取り除く
  const open = join(box([10, 10, 10]), { v: box([10, 10, 10], [30, 0, 0]).v, f: CUBE_FACES.slice(2).map((t) => [...t]) });
  // 食い込み: 2 つ目の直方体を 1 つ目の中へ 5 mm 入れる（どちらも単体では閉じた形で、辺では共有しない）
  const overlap = join(box([10, 10, 10]), box([10, 10, 10], [5, 5, 5]));
  const rows = [];
  for (const [name, mesh, expectBlocking, expectOpen] of [['開いた殻', open, ['open'], true], ['食い込む殻', overlap, ['self_intersection'], false]]) {
    const received = receive(write(mesh, 'stl'));
    assert.equal(received.gate.action, 'proceed', `${name}: 件数の関門は通る（形は見ない）`);
    const frame = confirmFrame({ format: 'stl', size: received.check.dimensions, unit: 'mm', up: '+z', confirmed: true });
    const summary = intakeSummary(summaryInput(received, frame));
    assert.equal(summary.ok, true, `${name}: 要約は作れる`);
    assert.equal(summary.unitAllowsExport, true, `${name}: 単位の条件は満たす`);
    assert.equal(summary.counts.components, 2);
    assert.ok(summary.notices.includes(COMPLETENESS_NOTICE));
    assert.ok(summary.notices.some((text) => /書き出せるかは形の検査の結果で決まります/.test(text)), `${name}: 検査が別だと示す`);

    const done = pipeline(received, frame);
    rows.push({ name, summaryOk: summary.ok, exportable: done.refusal === null });
    assert.ok(done.refusal, `${name}: 関門が拒否する`);
    assert.deepEqual(done.refusal.blocking, expectBlocking, name);
    assert.equal(done.report.exportable, false);
    assert.equal(done.report.check.watertight, !expectOpen, name);
    if (!expectOpen) {
      // 食い込みは、閉じた形の検査だけなら通る。自己交差の検査（gatedReport の合流）が止めている
      assert.equal(done.built.report.exportable, true, '合流前は通ってしまう形');
      assert.equal(done.report.selfIntersection.status, 'found');
    }
  }
  assert.deepEqual(rows.map((r) => [r.summaryOk, r.exportable]), [[true, false], [true, false]], '要約が ok: true でも、関門が拒否する組');
  // 閉じた形で自己交差の検査の結果が無い（検査できなかった）なら、きれいな形でも書き出さない
  const clean = receive(write(box([20, 20, 20]), 'stl'));
  const cleanFrame = confirmFrame({ format: 'stl', size: clean.check.dimensions, unit: 'mm', up: '+z', confirmed: true });
  const built = buildAsset(clean.parsed.mesh, { color: '#cccccc', name: 'x', operations: [...cleanFrame.operations] }, printer);
  assert.ok(exportRefusal(gatedReport(built.report, undefined)), '検査の結果が無いまま通さない');
  assert.equal(exportRefusal(gatedReport(built.report, selfIntersections(built.mesh))), null);
});

// ------------------------------------------------------------------------------------------------ 流れ 4

test('流れ 4: 表示上限 — 出どころ×段階の 4 通りの action と blocks。bad_input は破棄の指示でない。件数だけの要約は上限超過でも ok: true', () => {
  assert.deepEqual(DISPLAY_LIMITS, { triangles: 150_000, vertices: 450_000 });
  assert.deepEqual([...DISPLAY_BLOCKS], ['edit', 'confirm_save', 'export']);
  const over = DISPLAY_LIMITS.triangles + 1;
  const expected = [
    // [origin, stage, action, code, keepOriginal]
    ['user', 'intake', 'reject', 'display_limit_user', false],
    ['generated', 'intake', 'hold', 'display_limit_generated', true],
    ['user', 'processed', 'revert', 'display_limit_processed', true],
    ['generated', 'processed', 'revert', 'display_limit_processed', true],
  ];
  for (const [origin, stage, action, code, keepOriginal] of expected) {
    for (const input of [{ triangles: over, vertices: 8 }, { triangles: 12, vertices: DISPLAY_LIMITS.vertices + 1 }]) {
      const gate = displayGate({ ...input, origin, stage });
      assert.equal(gate.ok, false, `${origin}/${stage}`);
      assert.equal(gate.action, action, `${origin}/${stage}`);
      assert.equal(gate.code, code);
      assert.deepEqual([...gate.blocks], ['edit', 'confirm_save', 'export'], `${origin}/${stage}: export を含め全部止める`);
      assert.ok(gate.blocks.includes('export'));
      assert.equal(gate.keepOriginal, keepOriginal);
      assert.equal(gate.keepConfirmed, true, '直前の確定版は置き換えない');
    }
  }
  // ちょうど上限は通し、止める操作は無い
  const edge = displayGate({ triangles: DISPLAY_LIMITS.triangles, vertices: DISPLAY_LIMITS.vertices, origin: 'user', stage: 'intake' });
  assert.deepEqual([edge.action, edge.blocks.length], ['proceed', 0]);
  // 読めない入力は invalid。reject・hold・revert（受け付けない・保留・加工結果の破棄）のどれでもなく、原本と確定版に触れない
  for (const bad of [{ triangles: -1, vertices: 8, origin: 'generated', stage: 'intake' }, { triangles: 12, vertices: 8, origin: 'generated', stage: 'later' }, null]) {
    const gate = displayGate(bad);
    assert.equal(gate.code, 'bad_input');
    assert.equal(gate.action, 'invalid');
    assert.ok(!['reject', 'hold', 'revert'].includes(gate.action));
    assert.deepEqual([gate.keepOriginal, gate.keepConfirmed], [true, true]);
    assert.deepEqual([...gate.blocks], ['edit', 'confirm_save', 'export']);
  }
  // 要約は件数の関門を知らない: 上限を超える件数でも ok: true の要約を返す。「取り込める」は displayGate が決める
  const summary = intakeSummary({
    format: 'stl', triangles: over, vertices: over * 3, components: 1, bounds: { min: [0, 0, 0], max: [40, 20, 10] },
    frame: confirmFrame({ format: 'stl', size: [40, 20, 10], unit: 'mm', up: '+z', confirmed: true }),
  });
  assert.equal(summary.ok, true);
  assert.equal(displayGate({ triangles: over, vertices: over * 3, origin: 'user', stage: 'intake' }).action, 'reject');
});

// ------------------------------------------------------------------------------------------------ 流れ 5

test('流れ 5: 改ざん・取り違え — 別の形の確認結果・別の形式の確認結果は要約が bad_input（数値・外寸を出さない）。記録の書き換えも通らない', () => {
  const cube = receive(write(box([40, 20, 10]), 'stl'));
  const slab = receive(write(box([30, 20, 10]), 'stl'));
  const frameOfCube = confirmFrame({ format: 'stl', size: cube.check.dimensions, unit: 'mm', up: '+z', confirmed: true });
  assert.equal(frameOfCube.ok, true);
  // 自分の形では通る（前提）
  assert.equal(intakeSummary(summaryInput(cube, frameOfCube)).ok, true);

  // 別の形（外寸が違う）のメッシュの要約へ渡す
  const wrongShape = intakeSummary(summaryInput(slab, frameOfCube));
  assert.deepEqual(wrongShape, { ok: false, code: 'bad_input' });
  assert.equal(frameOperations(frameOfCube.frame, actualOf(slab)).code, 'mismatch', '操作の作り直しも拒否する');

  // 形式の取り違え: STL の確認結果を GLB として渡す（外寸が同じでも通らない）。逆向きも
  const asGlb = intakeSummary({ ...summaryInput(cube, frameOfCube), format: 'glb' });
  assert.deepEqual(asGlb, { ok: false, code: 'bad_input' });
  const glb = receive(write(box([40, 20, 10]), 'glb'));
  const frameOfGlb = confirmFrame({ format: 'glb', size: glb.check.dimensions, unit: 'm', up: '+z', confirmed: true });
  assert.deepEqual(intakeSummary({ ...summaryInput(glb, frameOfGlb), format: 'stl' }), { ok: false, code: 'bad_input' });

  // 記録の書き換え（単位だけ・外寸と目標だけ）は、実物と照合して拒否される
  const tamperedUnit = { ok: true, frame: { ...structuredClone(frameOfCube.frame), unit: 'm', mmPerUnit: 1000 } };
  assert.deepEqual(intakeSummary(summaryInput(cube, tamperedUnit)), { ok: false, code: 'bad_input' });
  const huge = structuredClone(frameOfCube.frame);
  huge.sourceSize = [4000, 2000, 1000];
  huge.scale.exactMm = 4000;
  huge.scale.to = 400;
  assert.deepEqual(intakeSummary(summaryInput(cube, { ok: true, frame: huge })), { ok: false, code: 'bad_input' });
  // 拒否の結果に、数値・寸法・文が混ざらない
  assert.deepEqual(Object.keys(wrongShape), ['ok', 'code']);
});
