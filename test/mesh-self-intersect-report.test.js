// 自己交差の検査結果を、外部メッシュ（自由造形の資産）のレポートへ合流させる（shared/mesh/asset.js の mergeSelfIntersection）。
// 実際の検査器（selfIntersections）の結果を使う。found と invalid（検査できなかった）は書き出しを止め、limited は書き出しを止めずに
// 未検証と warn を出し、clear は未検証の一覧から「自己交差」を外す。引数なしは何も変えない。外部通信なし（カーネルは同梱の WASM）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  SELF_INTERSECTION_REPORT_PAIRS, applyOperations, assetReport, mergeSelfIntersection, summarizeSelfIntersection,
} from '../shared/mesh/asset.js';
import { SELF_INTERSECT_MAX_TRIANGLES, selfIntersections } from '../shared/mesh/intersect.js';
import { checkMesh } from '../shared/mesh/check.js';
import { parseMesh } from '../shared/mesh/formats.js';
import { toGlb } from '../shared/geometry/export.js';
import { loadKernel } from '../shared/kernel.js';
import { blobMesh } from '../server/gen/mock.js';

before(() => loadKernel());

const printer = { name: 'test', build: [256, 256, 260] };
const ALL_UNVERIFIED = ['自己交差', '肉厚', '内部に隠れた面', '印刷できるかどうか'];
const SCALE = [{ op: 'scale', axis: 'longest', to: 60 }];
/** 最小の角 o、1 辺 s の立方体（閉じていて外向き。test/mesh-intersect.test.js と同じ面の並び）。 */
const cube = (o = [0, 0, 0], s = 2) => ({
  v: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((x, k) => o[k] + s * x)),
  f: [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
});
const merge = (...meshes) => {
  const v = [];
  const f = [];
  for (const m of meshes) {
    const base = v.length;
    v.push(...m.v.map((p) => [...p]));
    f.push(...m.f.map((t) => t.map((i) => i + base)));
  }
  return { v, f };
};
const moved = (mesh, d) => ({ v: mesh.v.map((p) => p.map((x, k) => x + d[k])), f: mesh.f.map((t) => [...t]) });
/** 操作を適用して、assetReport と、その形（実際に書き出す形）を返す。 */
function built(original, operations) {
  const applied = applyOperations(original, operations);
  return { mesh: applied.mesh, report: assetReport({ operations }, applied.mesh, printer, applied.steps) };
}
const onlyThreeKeys = (report, label) => {
  for (const issue of report.issues) assert.deepEqual(Object.keys(issue), ['id', 'level', 'text'], `${label}: ${issue.id}`);
};
const selfIssues = (report) => report.issues.filter((issue) => issue.id.startsWith('self_intersection'));

test('mergeSelfIntersection: 引数なし（undefined / null）はレポートをそのまま返す（従来の呼び出し・閉じていない形）', () => {
  const { report } = built(cube(), SCALE);
  const copy = structuredClone(report);
  assert.equal(mergeSelfIntersection(report), report);
  assert.equal(mergeSelfIntersection(report, undefined), report);
  assert.equal(mergeSelfIntersection(report, null), report);
  assert.deepEqual(report, copy);
  assert.equal('selfIntersection' in report, false);
  assert.deepEqual(report.unverified, ALL_UNVERIFIED);
});

test('mergeSelfIntersection: found（貫通する 2 つの立方体）は書き出しを止める。未検証から「自己交差」を外し、issue は 3 項目だけ', () => {
  const two = merge(cube(), cube([1, 1, 1]));
  // 前提: 閉じた検査だけでは通る形
  const sized = built(two, SCALE);
  assert.deepEqual([sized.report.exportable, sized.report.blocking, sized.report.check.watertight, sized.report.solid], [true, [], true, true]);
  const result = selfIntersections(sized.mesh);
  assert.equal(result.status, 'found');
  const before = structuredClone(sized.report);
  const merged = mergeSelfIntersection(sized.report, result);
  assert.deepEqual(sized.report, before, '引数のレポートは書き換えない');
  assert.deepEqual([merged.level, merged.exportable, merged.blocking], ['error', false, ['self_intersection']]);
  const [issue] = selfIssues(merged);
  assert.deepEqual([issue.id, issue.level], ['self_intersection', 'error']);
  assert.match(issue.text, new RegExp(`^面どうしが交差・接触しています（${result.count} 組）`));
  assert.ok(!/途中/.test(issue.text), '最後まで調べたときは「途中」と言わない');
  onlyThreeKeys(merged, 'found');
  assert.deepEqual(merged.unverified, ALL_UNVERIFIED.slice(1), '印刷できるかどうか・肉厚などは残る');
  assert.deepEqual(merged.check.unverified, ALL_UNVERIFIED, 'check の一覧（共有の配列）は書き換えない');
  const s = merged.selfIntersection;
  assert.deepEqual([s.status, s.count, s.limited, s.truncated, s.triangles, s.tested, s.degenerate], ['found', result.count, false, false, 24, 24, 0]);
  assert.deepEqual(s.pairs, result.pairs);
  assert.ok(s.pairs.every(([i, j]) => i < 12 && j >= 12), '組はすべて 2 つの立方体をまたぐ');
  // JSON にしても同じ（Infinity などを持たない）
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);

  // 既存の blocking（大きさ未指定）との組み合わせ: 両方が出る。順は既存の問題が先
  const unsized = built(two, []);
  const both = mergeSelfIntersection(unsized.report, selfIntersections(unsized.mesh));
  assert.deepEqual([both.level, both.exportable, both.blocking], ['error', false, ['unsized', 'self_intersection']]);
  onlyThreeKeys(both, 'unsized + found');
  // 造形範囲外 ＋ 交差
  const huge = built(two, [{ op: 'scale', axis: 'longest', to: 900 }]);
  assert.deepEqual(mergeSelfIntersection(huge.report, selfIntersections(huge.mesh)).blocking, ['build', 'self_intersection']);
});

test('mergeSelfIntersection: clear は未検証から「自己交差」を外すだけ（issue・blocking・level は変えない）。大きさ未指定の blocking はそのまま', () => {
  const { mesh, report } = built(cube(), SCALE);
  const result = selfIntersections(mesh);
  assert.equal(result.status, 'clear');
  const merged = mergeSelfIntersection(report, result);
  assert.deepEqual([merged.level, merged.exportable, merged.blocking, merged.issues], [report.level, true, [], report.issues]);
  assert.equal(merged.level, 'ok');
  assert.deepEqual(merged.unverified, ['肉厚', '内部に隠れた面', '印刷できるかどうか'], '「印刷できるかどうか」は残す（検査は印刷を保証しない）');
  assert.equal(merged.selfIntersection.status, 'clear');
  const unsized = built(cube(), []);
  const kept = mergeSelfIntersection(unsized.report, selfIntersections(unsized.mesh));
  assert.deepEqual([kept.level, kept.exportable, kept.blocking], ['error', false, ['unsized']]);
  assert.deepEqual(kept.unverified, ALL_UNVERIFIED.slice(1));
  // 面積ゼロの面があって調べていない面がある clear は、「自己交差」を外さない（intersect.js の配線の条件）
  const partial = mergeSelfIntersection(report, { ...result, degenerate: 1 });
  assert.deepEqual(partial.unverified, ALL_UNVERIFIED);
  assert.deepEqual(partial.issues, report.issues);
});

test('mergeSelfIntersection: limited（小さな上限で打ち切り）は書き出しを止めず、warn と未検証を出す。調べた量を文に添える', () => {
  const { mesh, report } = built(blobMesh(7), SCALE);
  assert.equal(report.exportable, true);
  const result = selfIntersections(mesh, { workLimit: 1000 });
  assert.equal(result.status, 'limited');
  const merged = mergeSelfIntersection(report, result);
  assert.deepEqual([merged.level, merged.exportable, merged.blocking], ['warn', true, []]);
  const [issue] = selfIssues(merged);
  assert.deepEqual([issue.id, issue.level], ['self_intersection_unverified', 'warn']);
  assert.match(issue.text, new RegExp(`面 ${result.scanned.toLocaleString('en-US')} / ${result.tested.toLocaleString('en-US')} 枚まで`));
  assert.match(issue.text, /未検証/);
  onlyThreeKeys(merged, 'limited');
  assert.deepEqual(merged.unverified, ALL_UNVERIFIED);
  assert.deepEqual([merged.selfIntersection.status, merged.selfIntersection.limited, merged.selfIntersection.workLimit], ['limited', true, 1000]);
  // 既存の error と一緒なら level は error のまま（warn で上書きしない）
  const unsized = built(blobMesh(7), []);
  const both = mergeSelfIntersection(unsized.report, selfIntersections(unsized.mesh, { workLimit: 1000 }));
  assert.deepEqual([both.level, both.blocking], ['error', ['unsized']]);
});

test('mergeSelfIntersection: 見つけたあとで打ち切った found は書き出しを止め、「途中まで」と言う', () => {
  const two = merge(cube(), cube([1, 1, 1]), moved(blobMesh(7), [50, 0, 0]));
  const { mesh, report } = built(two, SCALE);
  const whole = selfIntersections(mesh);
  assert.equal(whole.status, 'found');
  // 交差を見つけたあと、blob の途中で打ち切る量（全体の半分）
  const result = selfIntersections(mesh, { workLimit: Math.floor(whole.work / 2) });
  assert.deepEqual([result.status, result.limited], ['found', true]);
  const merged = mergeSelfIntersection(report, result);
  assert.ok(merged.blocking.includes('self_intersection'));
  assert.match(selfIssues(merged)[0].text, /途中まで/);
  assert.equal(merged.unverified.includes('自己交差'), false);
});

test('summarizeSelfIntersection: 状態が limited / clear でも、交差を数えていれば found として書き出しを止める（limited の印は残す）', () => {
  const { report } = built(merge(cube(), moved(blobMesh(7), [50, 0, 0])), SCALE);
  const cases = [
    [{ status: 'limited', limited: true, count: 2, pairs: [[0, 12], [1, 13]] }, true],
    [{ status: 'limited', limited: true, count: 1, pairs: [] }, true],
    [{ status: 'limited', limited: true, count: 0, pairs: [[0, 12]] }, true],
    [{ status: 'clear', count: 3, pairs: [[0, 12]] }, false],
  ];
  for (const [result, limited] of cases) {
    const summary = summarizeSelfIntersection(result);
    assert.deepEqual([summary.status, summary.limited], ['found', limited], JSON.stringify(result));
    const merged = mergeSelfIntersection(report, result);
    assert.deepEqual([merged.exportable, merged.blocking.includes('self_intersection')], [false, true], JSON.stringify(result));
  }
  // 検出なしの limited は従来どおり（書き出せる。warn）
  const none = mergeSelfIntersection(report, { status: 'limited', limited: true, count: 0, pairs: [] });
  assert.deepEqual([none.selfIntersection.status, none.blocking.includes('self_intersection')], ['limited', false]);
});

// 内部の語（検査器の status・reason の code・例外の名前）を利用者向けの文に出さない
const INTERNAL_WORDS = /invalid|limited|reason|size|error|Error|shape|index|coordinate|unknown|weird/;

test('mergeSelfIntersection: 40 万面を超える形は invalid（size）。検査できなかったので書き出しを止める（error。上限の数を添える）。未検証に残す', () => {
  // 実際に 400,001 面の配列を作って検査器に渡す（大きさの判定は配列の確保より前なので速い）
  const tri = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
  const big = { v: tri, f: Array.from({ length: SELF_INTERSECT_MAX_TRIANGLES + 1 }, () => [0, 1, 2]) };
  const result = selfIntersections(big);
  assert.deepEqual([result.status, result.reason.code], ['invalid', 'size']);
  const { report } = built(cube(), SCALE);
  assert.equal(report.exportable, true, '前提: ほかの検査では書き出せる形');
  const merged = mergeSelfIntersection(report, result);
  assert.deepEqual([merged.level, merged.exportable, merged.blocking], ['error', false, ['self_intersection_unchecked']]);
  const [issue] = selfIssues(merged);
  assert.deepEqual([issue.id, issue.level], ['self_intersection_unchecked', 'error']);
  assert.match(issue.text, /^自己交差を検査できなかったため、書き出しません（形の面・頂点の数が、検査の上限（面 400,000 枚・頂点 1,200,000 個）を超えています）。/);
  assert.doesNotMatch(issue.text, INTERNAL_WORDS);
  assert.deepEqual(merged.unverified, ALL_UNVERIFIED);
  assert.deepEqual([merged.selfIntersection.status, merged.selfIntersection.reason], ['invalid', { code: 'size' }]);
  onlyThreeKeys(merged, 'invalid');
  // ほかの invalid（不正な入力）・知らない status・例外の代わりの結果も、同じく書き出しを止める（検査したとは言わない）
  const cases = [
    [selfIntersections(null), /（形のデータを検査できませんでした）/],
    [{ status: 'weird' }, /（形のデータを検査できませんでした）/],
    [{}, /（形のデータを検査できませんでした）/],
    [{ status: 'invalid', reason: { code: 'error', message: 'boom /home/secret' } }, /（検査を最後まで行えませんでした。開き直すと、もう一度検査します）/],
  ];
  for (const [odd, why] of cases) {
    const m = mergeSelfIntersection(report, odd);
    assert.deepEqual([m.exportable, m.level, m.blocking, m.selfIntersection.status], [false, 'error', ['self_intersection_unchecked'], 'invalid'], JSON.stringify(odd));
    const [only] = selfIssues(m);
    assert.deepEqual([selfIssues(m).length, only.id, only.level], [1, 'self_intersection_unchecked', 'error']);
    assert.match(only.text, /^自己交差を検査できなかったため、書き出しません（/);
    assert.match(only.text, why);
    assert.doesNotMatch(only.text, INTERNAL_WORDS);
    assert.ok(!JSON.stringify(m).includes('boom'), '例外の文を持ち込まない');
    assert.deepEqual(m.unverified, ALL_UNVERIFIED);
    onlyThreeKeys(m, JSON.stringify(odd));
  }
  // 既存の error（大きさ未指定）と一緒なら両方。順は既存の問題が先
  const unsized = built(cube(), []);
  assert.deepEqual(mergeSelfIntersection(unsized.report, result).blocking, ['unsized', 'self_intersection_unchecked']);
});

test('mergeSelfIntersection: limited と invalid は同一視しない（limited は warn・書き出せる、invalid は error・書き出せない）。置き換えで issue は 1 つ', () => {
  const { mesh, report } = built(cube(), SCALE);
  const limitedResult = selfIntersections(mesh, { workLimit: 0 });
  assert.equal(limitedResult.status, 'limited');
  const unchecked = mergeSelfIntersection(report, { status: 'invalid', reason: { code: 'size' } });
  const limited = mergeSelfIntersection(unchecked, limitedResult);
  assert.deepEqual([limited.level, limited.exportable, limited.blocking, selfIssues(limited).map((issue) => [issue.id, issue.level])], ['warn', true, [], [['self_intersection_unverified', 'warn']]]);
  assert.doesNotMatch(selfIssues(limited)[0].text, /書き出しません/);
  const back = mergeSelfIntersection(limited, { status: 'invalid', reason: { code: 'size' } });
  assert.deepEqual([back.level, back.exportable, back.blocking, selfIssues(back).length], ['error', false, ['self_intersection_unchecked'], 1]);
  const clear = mergeSelfIntersection(back, selfIntersections(mesh));
  assert.deepEqual([clear.level, clear.exportable, clear.blocking, clear.issues], ['ok', true, [], report.issues]);
  assert.deepEqual(clear.unverified, ALL_UNVERIFIED.slice(1));
});

test('mergeSelfIntersection: 2 度合流させても issue は 1 つ（後の結果で置き換える）。found → clear で書き出せる状態へ戻る', () => {
  const { mesh, report } = built(cube(), SCALE);
  const found = { ...selfIntersections(mesh), status: 'found', count: 3, pairs: [[0, 5], [1, 7], [2, 9]] };
  const once = mergeSelfIntersection(report, found);
  const twice = mergeSelfIntersection(once, found);
  assert.equal(selfIssues(twice).length, 1);
  assert.deepEqual(twice.blocking, ['self_intersection']);
  const back = mergeSelfIntersection(twice, selfIntersections(mesh));
  assert.deepEqual([back.exportable, back.level, back.blocking, back.issues], [true, 'ok', [], report.issues]);
  const limited = mergeSelfIntersection(back, selfIntersections(mesh, { workLimit: 0 }));
  assert.deepEqual(limited.unverified, ALL_UNVERIFIED, '外した「自己交差」を、未検証に戻す');
  assert.equal(selfIssues(limited).length, 1);
});

test('summarizeSelfIntersection: 組は最大 100 組だけ並べ、数（count）は全部。truncated で切ったことを示す', () => {
  // 細かい塊をずらして重ねる（交差する組が 100 を大きく超える）
  const mesh = merge(blobMesh(3), moved(blobMesh(3), [0.3, 0.1, 0.05]));
  const all = selfIntersections(mesh, { maxPairs: Infinity });
  assert.equal(all.status, 'found');
  assert.ok(all.count > SELF_INTERSECTION_REPORT_PAIRS, `${all.count}`);
  const s = summarizeSelfIntersection(all);
  assert.equal(SELF_INTERSECTION_REPORT_PAIRS, 100);
  assert.deepEqual([s.count, s.pairs.length, s.truncated], [all.count, 100, true]);
  assert.deepEqual(s.pairs, all.pairs.slice(0, 100));
  // 既定の検査器の結果（maxPairs 100）も同じ要約
  const capped = selfIntersections(mesh);
  assert.deepEqual(summarizeSelfIntersection(capped).pairs, s.pairs);
  assert.equal(summarizeSelfIntersection(capped).truncated, true);
  assert.match(mergeSelfIntersection(built(cube(), SCALE).report, all).issues.at(-1).text, new RegExp(`（${all.count.toLocaleString('en-US')} 組）`));
});

test('模擬の自由造形の形（種 50 個）: 生成の出力（GLB）を読み、大きさを合わせた形は、すべて閉じていて自己交差 clear', () => {
  const times = [];
  for (let seed = 1; seed <= 50; seed++) {
    const unit = blobMesh(seed);
    // 模擬のプロバイダーと同じ作り方（1000 倍して GLB へ。読み取りで 1/1000 に戻る）
    const bytes = new Uint8Array(toGlb({ v: unit.v.map((p) => [p[0] * 1000, p[1] * 1000, p[2] * 1000]), f: unit.f }, { name: 'mock' }));
    const original = parseMesh(bytes).mesh;
    for (const operations of [[], [{ op: 'scale', axis: 'z', to: 90 }]]) {
      const { mesh } = applyOperations(original, operations);
      assert.equal(checkMesh(mesh).watertight, true, `seed ${seed}`);
      const started = performance.now();
      const r = selfIntersections(mesh);
      times.push(performance.now() - started);
      assert.equal(r.status, 'clear', `seed ${seed} ${JSON.stringify(operations)}: ${r.status} ${JSON.stringify(r.pairs.slice(0, 5))}`);
      assert.deepEqual([r.limited, r.degenerate, r.scanned === r.tested], [false, 0, true], `seed ${seed}`);
    }
  }
  times.sort((a, b) => a - b);
  // 参考の実測（合否には使わない）: 模擬の形 3,024 面での検査の時間
  console.log(`# 模擬の形の自己交差の検査: 100 回 中央値 ${times[50].toFixed(1)}ms / 最大 ${times.at(-1).toFixed(1)}ms`);
});
