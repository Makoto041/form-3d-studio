// 方式ごとの占有の状態機械（server/gen/occupancy.js。製品には未結線）の試験。偽の時計・決定論的・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOccupancy, DEFAULT_LIMITS } from '../server/gen/occupancy.js';
import { createLocalSimProvider } from './local-sim.fixture.js';

const clock = (t = 1000) => { const c = { t, now: () => c.t, tick(ms) { c.t += ms; } }; return c; };
// 既存の試験を読みやすく保つための薄い包み: acquire で得た lease を (方式, ジョブ) ごとに覚え、以後の操作に自動で渡す。
// 未知のジョブには、どの取得にも一致しない lease を渡す。lease そのものの試験は raw（素のモジュール）を直接使う。
function lenient(raw) {
  const leases = new Map();
  const key = (p, j) => `${p}\u0000${j}`;
  const lease = (p, j) => leases.get(key(p, j)) ?? 999_999;
  return {
    raw,
    acquire(p, j, o) { const r = raw.acquire(p, j, o); if (r.ok) leases.set(key(p, j), r.lease); return r; },
    release: (p, j, outcome) => raw.release(p, j, lease(p, j), outcome),
    markTimedOut: (p, j, o) => raw.markTimedOut(p, j, lease(p, j), o),
    confirmStopped: (p, j, e) => raw.confirmStopped(p, j, lease(p, j), e),
    recover: (p, i) => raw.recover(p, i),
    state: (p) => raw.state(p),
    history: (p) => raw.history(p),
    snapshot: () => raw.snapshot(),
    restore: (x) => raw.restore(x),
    size: () => raw.size(),
  };
}
const make = (limits, t) => { const c = clock(t); const raw = createOccupancy({ now: c.now, limits }); return { c, raw, occ: lenient(raw) }; };
const IN_PROC = { settlesAfterExit: true }; // 決着が終了の後にしか来ない同一プロセス内の呼び出し（模擬の hang・ignore-abort）の宣言
const P = 'local-sim';
const codes = (r) => [r.ok, r.code];

test('設定: now が無い・未知の limits・範囲外は作成時に拒否', () => {
  assert.throws(() => createOccupancy({}), /now/);
  assert.throws(() => createOccupancy({ now: () => 0, limits: { x: 1 } }), /未知/);
  assert.throws(() => createOccupancy({ now: () => 0, limits: { historyMax: 0 } }), /範囲外/);
  assert.throws(() => createOccupancy({ now: () => 0, limits: { stopConfirmMs: 1.5 } }), /範囲外/);
});

test('正常系（settlesAfterExit を宣言した方式）: acquire → running → release で free。失敗でも free', () => {
  const { occ } = make();
  assert.equal(occ.state(P).state, 'free');
  assert.deepEqual(codes(occ.acquire(P, 'j1', IN_PROC)), [true, undefined]);
  assert.deepEqual([occ.state(P).state, occ.state(P).jobId], ['running', 'j1']);
  assert.deepEqual(codes(occ.release(P, 'j1', 'succeeded')), [true, undefined]);
  assert.equal(occ.state(P).state, 'free');
  occ.acquire(P, 'j2', IN_PROC);
  assert.equal(occ.release(P, 'j2', 'failed').ok, true);
  assert.equal(occ.acquire(P, 'j3', IN_PROC).ok, true);
});

// 独立 QA の P1-a: 宣言の無い方式で、失敗の決着（プロセスは未終了）のあとに次の取得が通っていた
test('既定（宣言なし）: running 中の release は成功でも失敗でも free にしない。終了の確認（exit / resource_released）のあとだけ次が通る', () => {
  for (const outcome of ['failed', 'succeeded']) for (const kind of ['exit', 'resource_released']) {
    const { c, occ } = make(undefined, 1000);
    occ.acquire(P, 'j1');
    assert.deepEqual(codes(occ.release(P, 'j1', outcome)), [false, 'stopping'], outcome);
    assert.deepEqual([occ.state(P).state, occ.state(P).jobId, occ.state(P).stopDeadline], ['stopping', 'j1', 1000 + DEFAULT_LIMITS.stopConfirmMs]);
    assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stopping'], '終了の確認の前に次の取得は通らない');
    assert.deepEqual(occ.history(P).at(-1), { at: 1000, event: 'settled_unconfirmed', jobId: 'j1', outcome });
    c.tick(10);
    // 二重の release・遅れて届いた markTimedOut でも期限は延びない
    assert.deepEqual(codes(occ.release(P, 'j1', outcome)), [false, 'stopping']);
    assert.equal(occ.markTimedOut(P, 'j1').ok, true);
    assert.equal(occ.state(P).stopDeadline, 1000 + DEFAULT_LIMITS.stopConfirmMs);
    assert.equal(occ.confirmStopped(P, 'j1', { kind }).ok, true);
    assert.equal(occ.acquire(P, 'j2').ok, true);
  }
});

// 独立 QA の P1-b: 中止の listener の中で同期に拒否するランナーでは、release が markTimedOut より先に届く
test('既定（宣言なし）: release → markTimedOut の順でも markTimedOut → release の順でも、確認までは次が通らない。確認が来なければ stuck', () => {
  for (const order of ['release-first', 'timeout-first']) {
    const { c, occ } = make();
    occ.acquire(P, 'j1');
    if (order === 'release-first') { occ.release(P, 'j1', 'failed'); occ.markTimedOut(P, 'j1'); } else { occ.markTimedOut(P, 'j1'); occ.release(P, 'j1', 'failed'); }
    assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stopping'], order);
    c.tick(DEFAULT_LIMITS.stopConfirmMs);
    assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stuck'], order);
    assert.deepEqual(codes(occ.release(P, 'j1', 'failed')), [false, 'stuck']);
    assert.equal(occ.recover(P, { confirmedBy: 'owner', basis: 'プロセスが無いことを確認' }).ok, true);
    assert.equal(occ.acquire(P, 'j2').ok, true);
  }
});

test('終了の確認が決着より先に届く順序: running 中の exit で free。後から届く release は unknown_job で、次のジョブに効かない', () => {
  const { raw } = make();
  const a = raw.acquire(P, 'j1');
  assert.equal(raw.confirmStopped(P, 'j1', a.lease, { kind: 'exit' }).ok, true);
  assert.equal(raw.state(P).state, 'free');
  const b = raw.acquire(P, 'j2');
  assert.deepEqual(codes(raw.release(P, 'j1', a.lease, 'failed')), [false, 'unknown_job']);
  assert.deepEqual([raw.state(P).state, raw.state(P).jobId], ['running', 'j2']);
  assert.equal(b.ok, true);
});

test('busy: running 中の acquire（同じ方式）は拒否。別の方式は独立', () => {
  const { occ } = make();
  occ.acquire(P, 'j1');
  assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'busy']);
  assert.deepEqual(codes(occ.acquire(P, 'j1')), [false, 'busy'], '同じジョブの二重 acquire も busy');
  assert.equal(occ.acquire('other', 'j3').ok, true);
  assert.equal(occ.state(P).jobId, 'j1', '拒否で状態は変わらない');
});

test('時間切れ: stopping の間は拒否。確認で解放。確認後は次を受け付ける', () => {
  const { c, occ } = make();
  occ.acquire(P, 'j1');
  assert.equal(occ.markTimedOut(P, 'j1').ok, true);
  assert.equal(occ.state(P).state, 'stopping');
  c.tick(DEFAULT_LIMITS.stopConfirmMs - 1);
  assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stopping']);
  assert.equal(occ.markTimedOut(P, 'j1').ok, true, '再要求は冪等');
  assert.equal(occ.state(P).stopDeadline, 1000 + DEFAULT_LIMITS.stopConfirmMs, '再要求で期限は延びない');
  assert.deepEqual(codes(occ.confirmStopped(P, 'j1', { kind: 'exit', detail: 'pid 1 exit 0' })), [true, undefined]);
  assert.equal(occ.acquire(P, 'j2').ok, true);
});

test('stopping 中の release は free にしない（既定）。履歴に settled_unconfirmed を残し、期限は延びない。確認（exit）だけが free にする', () => {
  const { c, occ } = make();
  occ.acquire(P, 'j1');
  occ.markTimedOut(P, 'j1', { reason: 'cancel' });
  c.tick(10);
  assert.deepEqual(codes(occ.release(P, 'j1', 'failed')), [false, 'stopping']);
  assert.deepEqual([occ.state(P).state, occ.state(P).stopDeadline], ['stopping', 1000 + DEFAULT_LIMITS.stopConfirmMs], '状態は stopping のまま・期限は延びない');
  assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stopping']);
  assert.deepEqual(codes(occ.confirmStopped(P, 'j1', { kind: 'settled' })), [false, 'bad_input'], '宣言の無い方式は settled を証拠にできない');
  assert.equal(occ.state(P).state, 'stopping');
  assert.equal(occ.confirmStopped(P, 'j1', { kind: 'exit' }).ok, true);
  const h = occ.history(P);
  assert.deepEqual(h.map((e) => e.event), ['acquired', 'stop_requested', 'settled_unconfirmed', 'stopped']);
  assert.deepEqual([h[1].reason, h[2].outcome, h[3].evidence], ['cancel', 'failed', 'exit']);
});

test('settlesAfterExit を宣言した方式: stopping 中の release と settled の確認で free になる（決着 = 終了）', () => {
  const a = make();
  a.occ.acquire(P, 'j1', IN_PROC); a.occ.markTimedOut(P, 'j1', { reason: 'cancel' });
  assert.equal(a.occ.release(P, 'j1', 'failed').ok, true);
  assert.equal(a.occ.state(P).state, 'free');
  const h = a.occ.history(P);
  assert.deepEqual(h.map((e) => e.event), ['acquired', 'stop_requested', 'stopped']);
  assert.deepEqual([h[1].reason, h[2].evidence], ['cancel', 'settled']);
  const b = make();
  b.occ.acquire(P, 'j1', IN_PROC); b.occ.markTimedOut(P, 'j1');
  assert.equal(b.occ.confirmStopped(P, 'j1', { kind: 'settled' }).ok, true);
  assert.equal(b.occ.acquire(P, 'j2').ok, true);
  // 宣言は取得ごと: 次の取得では既定（false）に戻る
  b.occ.markTimedOut(P, 'j2');
  assert.deepEqual(codes(b.occ.release(P, 'j2', 'failed')), [false, 'stopping']);
  for (const bad of [null, [], { settlesAfterExit: 1 }, { settlesAfterExit: 'true' }, { x: true }]) assert.deepEqual(codes(make().occ.acquire(P, 'j1', bad)), [false, 'bad_input'], JSON.stringify(bad));
});

test('確認が来ない: 期限で stuck。後続を拒否し続け、時間が経っても自動では free に戻らない。release・confirm でも戻らない', () => {
  const { c, occ } = make();
  occ.acquire(P, 'j1');
  occ.markTimedOut(P, 'j1');
  c.tick(DEFAULT_LIMITS.stopConfirmMs); // ちょうど期限
  assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stuck']);
  assert.equal(occ.state(P).stuckReason, 'confirm_timeout');
  c.tick(10 * 24 * 3600 * 1000);
  assert.deepEqual(codes(occ.acquire(P, 'j2')), [false, 'stuck'], '10 日後も stuck');
  assert.deepEqual(codes(occ.release(P, 'j1', 'succeeded')), [false, 'stuck'], '遅れた決着でも自動では解放しない');
  assert.deepEqual(codes(occ.confirmStopped(P, 'j1', { kind: 'exit' })), [false, 'stuck']);
  assert.deepEqual(codes(occ.markTimedOut(P, 'j1')), [false, 'stuck']);
  assert.equal(occ.state(P).state, 'stuck');
  assert.equal(occ.acquire('other', 'j9').ok, true, '他の方式は影響を受けない');
});

test('時計が戻っても stuck は解けず、stopping の期限は早まらない', () => {
  const { c, occ } = make(undefined, 100);
  occ.acquire(P, 'j1'); occ.markTimedOut(P, 'j1');
  c.t = 0;
  assert.equal(occ.state(P).state, 'stopping');
  c.t = 100 + DEFAULT_LIMITS.stopConfirmMs;
  assert.equal(occ.state(P).state, 'stuck');
  c.t = 0;
  assert.equal(occ.state(P).state, 'stuck');
});

test('recover: stuck だけ。誰が・いつ・何を根拠に、を履歴に残し、free になる', () => {
  const { c, occ } = make();
  assert.deepEqual(codes(occ.recover(P, { confirmedBy: 'owner', basis: 'x' })), [false, 'not_stuck'], '未知の方式');
  occ.acquire(P, 'j1');
  assert.deepEqual(codes(occ.recover(P, { confirmedBy: 'owner', basis: 'x' })), [false, 'not_stuck'], 'running');
  occ.markTimedOut(P, 'j1');
  assert.deepEqual(codes(occ.recover(P, { confirmedBy: 'owner', basis: 'x' })), [false, 'not_stuck'], 'stopping');
  c.tick(DEFAULT_LIMITS.stopConfirmMs);
  for (const bad of [undefined, null, {}, { confirmedBy: 'owner' }, { basis: 'x' }, { confirmedBy: '', basis: 'x' }, { confirmedBy: 'o', basis: ' ' }, { confirmedBy: 'o', basis: 'x', extra: 1 }, { confirmedBy: 5, basis: 'x' }, { confirmedBy: 'o', basis: 'a\nb' }, { confirmedBy: 'o'.repeat(65), basis: 'x' }]) {
    assert.deepEqual(codes(occ.recover(P, bad)), [false, 'bad_input'], JSON.stringify(bad));
  }
  assert.equal(occ.state(P).state, 'stuck', '不正な recover で状態は変わらない');
  c.tick(5);
  const at = c.t;
  assert.equal(occ.recover(P, { confirmedBy: 'owner', basis: 'nvidia-smi で GPU のプロセスが無いことを確認' }).ok, true);
  assert.equal(occ.state(P).state, 'free');
  const rec = occ.history(P).at(-1);
  assert.deepEqual(rec, { at, event: 'recovered', jobId: 'j1', confirmedBy: 'owner', basis: 'nvidia-smi で GPU のプロセスが無いことを確認' });
  assert.equal(occ.acquire(P, 'j2').ok, true);
  assert.deepEqual(codes(occ.recover(P, { confirmedBy: 'owner', basis: 'x' })), [false, 'not_stuck'], '二重の recover');
});

test('二重 release・他のジョブの release・未知のジョブ・未知の方式で状態が壊れない', () => {
  const { occ } = make();
  occ.acquire(P, 'j1', IN_PROC);
  assert.deepEqual(codes(occ.release(P, 'j2', 'succeeded')), [false, 'unknown_job']);
  assert.deepEqual(codes(occ.markTimedOut(P, 'j2')), [false, 'unknown_job']);
  assert.deepEqual(codes(occ.confirmStopped(P, 'j2', { kind: 'exit' })), [false, 'unknown_job']);
  assert.deepEqual([occ.state(P).state, occ.state(P).jobId], ['running', 'j1']);
  assert.equal(occ.release(P, 'j1', 'succeeded').ok, true);
  assert.deepEqual(codes(occ.release(P, 'j1', 'succeeded')), [false, 'unknown_job'], '二重 release');
  assert.deepEqual(codes(occ.release('nothing', 'j1', 'succeeded')), [false, 'unknown_job']);
  assert.equal(occ.size(), 1, '未知の方式の操作で記録が増えない');
  assert.equal(occ.state('nothing').state, 'free');
  assert.equal(occ.size(), 1);
  assert.equal(occ.acquire(P, 'j3').ok, true);
});

test('不正な入力は bad_input で、例外を投げず状態を変えない', () => {
  const { occ } = make();
  const weird = [undefined, null, 1, {}, [], '', ' ', 'A', 'a b', '../x', 'x'.repeat(65), '__proto__x'];
  for (const p of weird) {
    assert.deepEqual(codes(occ.acquire(p, 'j1')), [false, 'bad_input'], String(p));
    assert.deepEqual(codes(occ.release(p, 'j1', 'succeeded')), [false, 'bad_input']);
    assert.deepEqual(codes(occ.markTimedOut(p, 'j1')), [false, 'bad_input']);
    assert.deepEqual(codes(occ.confirmStopped(p, 'j1', { kind: 'exit' })), [false, 'bad_input']);
    assert.equal(occ.state(p).state, 'free');
  }
  for (const j of [undefined, null, 1, '', ' ', 'a b', 'x'.repeat(129), '\n']) assert.deepEqual(codes(occ.acquire(P, j)), [false, 'bad_input'], String(j));
  assert.equal(occ.size(), 0, '不正な入力で記録が増えない');
  occ.acquire(P, 'j1');
  for (const o of [undefined, 'ok', 'timeout', null]) assert.deepEqual(codes(occ.release(P, 'j1', o)), [false, 'bad_input']);
  for (const r of ['x', null, 1]) assert.deepEqual(codes(occ.markTimedOut(P, 'j1', { reason: r })), [false, 'bad_input']);
  occ.markTimedOut(P, 'j1');
  for (const e of [undefined, null, 'exit', {}, { kind: 'x' }, { kind: 'exit', extra: 1 }, { kind: 'exit', detail: '' }, { kind: 'exit', detail: 'x'.repeat(201) }, { kind: 'exit', detail: 'a\u0000' }]) {
    assert.deepEqual(codes(occ.confirmStopped(P, 'j1', e)), [false, 'bad_input'], JSON.stringify(e));
  }
  assert.equal(occ.state(P).state, 'stopping');
  for (const l of [undefined, null, 0, -1, 1.5, '1', Number.NaN, 2 ** 60]) {
    assert.deepEqual(codes(occ.raw.release(P, 'j1', l, 'succeeded')), [false, 'bad_input'], `lease ${String(l)}`);
    assert.deepEqual(codes(occ.raw.markTimedOut(P, 'j1', l)), [false, 'bad_input']);
    assert.deepEqual(codes(occ.raw.confirmStopped(P, 'j1', l, { kind: 'exit' })), [false, 'bad_input']);
  }
  assert.equal(occ.state(P).state, 'stopping');
});

test('不正な時計（NaN・例外）は bad_input で拒否し、状態を変えない', () => {
  let t = 5;
  const occ = createOccupancy({ now: () => { if (t === 'throw') throw new Error('x'); return t; } });
  occ.acquire(P, 'j1');
  for (t of [Number.NaN, 'throw', undefined]) {
    assert.deepEqual(codes(occ.release(P, 'j1', 'succeeded')), [false, 'bad_input']);
    assert.deepEqual(codes(occ.acquire('b', 'j2')), [false, 'bad_input']);
  }
  t = 6;
  assert.equal(occ.state(P).state, 'running');
});

test('結果と state は凍結され、受け取った側が書き換えても内部に影響しない。snapshot は写し', () => {
  const { occ } = make();
  const r = occ.acquire(P, 'j1');
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.state));
  const s = occ.snapshot();
  s.providers[P].state = 'free';
  s.providers[P].history.length = 0;
  assert.equal(occ.state(P).state, 'running');
  assert.equal(occ.history(P).length, 1);
  occ.history(P)[0].event = 'x';
  assert.equal(occ.history(P)[0].event, 'acquired');
});

test('snapshot / restore: JSON を経由して復元でき、free はそのまま。running・stopping は stuck になる', () => {
  const a = make();
  a.occ.acquire('stk', 'j4'); a.occ.markTimedOut('stk', 'j4'); a.c.tick(DEFAULT_LIMITS.stopConfirmMs);
  a.occ.acquire('run', 'j1');
  a.occ.acquire('stop', 'j2'); a.occ.markTimedOut('stop', 'j2');
  a.occ.acquire('done', 'j3', IN_PROC); a.occ.release('done', 'j3', 'succeeded');
  const snap = JSON.parse(JSON.stringify(a.occ.snapshot()));
  assert.deepEqual(Object.fromEntries(Object.entries(snap.providers).map(([k, v]) => [k, v.state])), { run: 'running', stop: 'stopping', done: 'free', stk: 'stuck' });

  const b = make(undefined, 9000);
  assert.deepEqual(b.occ.restore(snap), { ok: true });
  assert.deepEqual(['run', 'stop', 'done', 'stk'].map((k) => b.occ.state(k).state), ['stuck', 'stuck', 'free', 'stuck']);
  assert.deepEqual([b.occ.state('run').stuckReason, b.occ.state('stk').stuckReason], ['restart', 'confirm_timeout']);
  assert.deepEqual([b.occ.state('run').jobId, b.occ.state('stop').jobId], ['j1', 'j2'], '何が動いていたかを残す');
  for (const k of ['run', 'stop', 'stk']) assert.deepEqual(codes(b.occ.acquire(k, 'n1')), [false, 'stuck'], k);
  assert.equal(b.occ.acquire('done', 'n1').ok, true);
  assert.deepEqual(b.occ.history('run').at(-1), { at: 9000, event: 'restored_stuck', jobId: 'j1', from: 'running' });
  assert.equal(b.occ.recover('run', { confirmedBy: 'owner', basis: '再起動後にプロセスが無いことを確認' }).ok, true);
  assert.equal(b.occ.acquire('run', 'n2').ok, true);
});

test('restore: 不正な写しは拒否し、何も変えない（空のままで、あとから正しい写しを入れられる）（未知のキー・型違い・不整合・上限超過）', () => {
  const src = make();
  src.occ.acquire(P, 'j1');
  const good = src.occ.snapshot();
  const { occ } = make();
  const clone = () => JSON.parse(JSON.stringify(good));
  const bads = [
    undefined, null, [], 'x', {}, { version: 2, providers: {} }, { version: 1 }, { version: 1, providers: [], extra: 1 },
    (() => { const s = clone(); s.extra = 1; return s; })(),
    (() => { const s = clone(); s.providers.BAD = s.providers[P]; return s; })(),
    (() => { const s = clone(); s.providers[P].state = 'weird'; return s; })(),
    (() => { const s = clone(); s.providers[P].jobId = null; return s; })(), // running なのに jobId なし
    (() => { const s = clone(); s.providers[P].state = 'free'; return s; })(), // free なのに jobId あり
    (() => { const s = clone(); s.providers[P].since = 'x'; return s; })(),
    (() => { const s = clone(); s.providers[P].extra = 1; return s; })(),
    (() => { const s = clone(); s.providers[P].stuckReason = 'restart'; return s; })(),
    (() => { const s = clone(); s.providers[P].history = 'x'; return s; })(),
    (() => { const s = clone(); s.providers[P].history = Array.from({ length: 51 }, () => ({ at: 1, event: 'acquired', jobId: 'j1' })); return s; })(),
    (() => { const s = clone(); s.providers[P].history[0].event = 'hack'; return s; })(),
    (() => { const s = clone(); s.providers[P].history[0].x = 1; return s; })(),
    (() => { const s = clone(); s.providers[P].jobId = '../x'; return s; })(),
  ];
  for (const [i, bad] of bads.entries()) {
    assert.deepEqual(occ.restore(bad), { ok: false, code: 'bad_input' }, `bad ${i}`);
    assert.deepEqual([occ.size(), occ.state(P).state], [0, 'free'], `bad ${i}: 何も入らない`);
  }
  assert.deepEqual(occ.restore(clone()), { ok: true }, '失敗のあとでも、空のままなので正しい写しを入れられる');
  assert.equal(occ.state(P).state, 'stuck');
  const small = createOccupancy({ now: () => 0, limits: { maxProviders: 1 } });
  const two = { version: 1, providers: { a: { state: 'free', jobId: null, since: 0, stopDeadline: null, stuckReason: null, history: [] }, b: { state: 'free', jobId: null, since: 0, stopDeadline: null, stuckReason: null, history: [] } } };
  assert.deepEqual(small.restore(two), { ok: false, code: 'limit' });
  // 件数の上限は、各記録を解析する前に確かめる（中身が不正でも limit。解析の費用を払わない）
  const junk = { version: 1, providers: { a: 1, b: 2, c: 3 } };
  assert.deepEqual(small.restore(junk), { ok: false, code: 'limit' });
  assert.equal(small.size(), 0);
});

test('restore は記録が空（一度も操作していない）のときだけ。running・stopping・stuck・free（履歴あり）では not_empty で何も変えない', () => {
  const empty = { version: 1, providers: {} };
  const freeSnap = { version: 1, providers: { [P]: { state: 'free', jobId: null, since: 0, stopDeadline: null, stuckReason: null, history: [] } } };
  const cases = {
    running: (x) => x.occ.acquire(P, 'j1'),
    stopping: (x) => { x.occ.acquire(P, 'j1'); x.occ.markTimedOut(P, 'j1'); },
    stuck: (x) => { x.occ.acquire(P, 'j1'); x.occ.markTimedOut(P, 'j1'); x.c.tick(DEFAULT_LIMITS.stopConfirmMs); },
    '履歴あり（free）': (x) => { x.occ.acquire(P, 'j1'); x.occ.release(P, 'j1', 'succeeded'); },
  };
  for (const [name, setup] of Object.entries(cases)) {
    for (const snap of [empty, freeSnap]) {
      const x = make();
      setup(x);
      const before = JSON.stringify([x.occ.snapshot(), x.occ.state(P)]);
      assert.deepEqual(x.occ.restore(snap), { ok: false, code: 'not_empty' }, name);
      assert.equal(JSON.stringify([x.occ.snapshot(), x.occ.state(P)]), before, `${name}: 何も変わらない`);
    }
  }
  const s = make();
  s.occ.acquire(P, 'j1'); s.occ.markTimedOut(P, 'j1'); s.c.tick(DEFAULT_LIMITS.stopConfirmMs);
  s.occ.restore(freeSnap);
  assert.deepEqual(codes(s.occ.acquire(P, 'j2')), [false, 'stuck'], 'free の写しで stuck は消えない（recover だけが解く）');
  // 2 回目の restore（空の写しを入れたあとでも、操作が 1 回でもあれば不可）
  const t = make();
  assert.deepEqual(t.occ.restore(empty), { ok: true });
  t.occ.acquire(P, 'j1');
  assert.deepEqual(t.occ.restore(freeSnap), { ok: false, code: 'not_empty' });
  assert.equal(t.occ.state(P).state, 'running');
});

test('入力の getter: 各値は 1 回だけ読む（検査と使用の間に変えられない）。getter が例外を投げても外へ出ず bad_input で、状態は変わらない', () => {
  const flip = (obj, key, first, later) => { let n = 0; Object.defineProperty(obj, key, { enumerable: true, get() { n += 1; return n === 1 ? first : later; } }); return () => n; };
  const boom = (obj, key) => Object.defineProperty(obj, key, { enumerable: true, get() { throw new Error('boom'); } });

  const a = make();
  a.occ.acquire(P, 'j1'); a.occ.markTimedOut(P, 'j1');
  const ev = { kind: 'exit' };
  const reads = flip(ev, 'detail', 'ok', `${'x'.repeat(100_000)}\u0000`);
  assert.equal(a.occ.confirmStopped(P, 'j1', ev).ok, true);
  assert.equal(reads(), 1, 'detail は 1 回だけ読む');
  assert.deepEqual(a.occ.history(P).at(-1).detail, 'ok', '履歴に入るのは検査した値');

  const b = make();
  b.occ.acquire(P, 'j1'); b.occ.markTimedOut(P, 'j1');
  const bad = {}; boom(bad, 'kind');
  assert.deepEqual(codes(b.occ.confirmStopped(P, 'j1', bad)), [false, 'bad_input']);
  const bad2 = { kind: 'exit' }; boom(bad2, 'detail');
  assert.deepEqual(codes(b.occ.confirmStopped(P, 'j1', bad2)), [false, 'bad_input']);
  assert.equal(b.occ.state(P).state, 'stopping');
  const r1 = {}; boom(r1, 'reason');
  assert.deepEqual(codes(b.occ.markTimedOut(P, 'j1', r1)), [false, 'bad_input']);
  const r2 = {}; boom(r2, 'settlesAfterExit');
  assert.deepEqual(codes(b.occ.acquire('other', 'j9', r2)), [false, 'bad_input']);
  assert.equal(b.occ.size(), 1, '失敗で記録が増えない');
  const rv = {}; boom(rv, 'basis'); rv.confirmedBy = 'o';
  assert.deepEqual(codes(b.occ.recover(P, rv)), [false, 'bad_input']);
  assert.equal(b.occ.state(P).state, 'stopping');
  const proxy = new Proxy({}, { getPrototypeOf() { throw new Error('boom'); } });
  assert.deepEqual(codes(b.occ.confirmStopped(P, 'j1', proxy)), [false, 'bad_input']);

  // restore: 写しの getter（state が 1 回目と 2 回目以降で違う）。複製を 1 回読むだけなので、不整合な記録は入らない
  const c = make();
  const rec = { jobId: 'j', since: 0, stopDeadline: null, stuckReason: 'restart', history: [] };
  const n = flip(rec, 'state', 'stuck', 'free');
  assert.deepEqual(c.occ.restore({ version: 1, providers: { [P]: rec } }), { ok: true });
  assert.equal(n(), 1);
  assert.deepEqual([c.occ.state(P).state, c.occ.state(P).jobId], ['stuck', 'j'], '検査した値のまま復元される');
  const d = make();
  const rec2 = { state: 'free', jobId: null, since: 0, stopDeadline: null, stuckReason: null }; boom(rec2, 'history');
  assert.deepEqual(d.occ.restore({ version: 1, providers: { [P]: rec2 } }), { ok: false, code: 'bad_input' });
  assert.equal(d.occ.size(), 0);
});

test('lease: 取得ごとに増え、遅れて届いた操作は同じ jobId を使い直した後のジョブに効かない', () => {
  const { c, raw } = make();
  const a = raw.acquire(P, 'J', IN_PROC);
  assert.deepEqual([a.ok, a.lease], [true, 1]);
  raw.release(P, 'J', a.lease, 'succeeded');
  const b = raw.acquire(P, 'J', IN_PROC);
  assert.equal(b.lease, 2, '同じ jobId でも別の lease');
  assert.deepEqual(codes(raw.release(P, 'J', a.lease, 'succeeded')), [false, 'unknown_job'], '古い lease の release は無視される');
  assert.deepEqual(codes(raw.markTimedOut(P, 'J', a.lease)), [false, 'unknown_job']);
  assert.deepEqual(codes(raw.confirmStopped(P, 'J', a.lease, { kind: 'exit' })), [false, 'unknown_job']);
  assert.deepEqual([raw.state(P).state, raw.state(P).jobId], ['running', 'J'], '後のジョブは占有したまま');
  assert.equal(raw.release(P, 'J', b.lease, 'succeeded').ok, true);
  // stuck → recover のあとの再利用
  const d = raw.acquire(P, 'J');
  raw.markTimedOut(P, 'J', d.lease); c.tick(DEFAULT_LIMITS.stopConfirmMs);
  raw.recover(P, { confirmedBy: 'owner', basis: '確認した' });
  const e = raw.acquire(P, 'J');
  assert.deepEqual(codes(raw.release(P, 'J', d.lease, 'succeeded')), [false, 'unknown_job'], '復旧前の決着が、復旧後のジョブを解放しない');
  assert.equal(raw.state(P).state, 'running');
  assert.equal(e.lease > d.lease, true);
  assert.equal(raw.acquire('other', 'k').lease > e.lease, true, 'lease は方式をまたいで増える');
});

test('生成を呼ぶ前の失敗（予約の拒否・見積もり使用済み・DB 失敗など）: acquire のあと confirmStopped(not_started) で free に戻り、次が通る。忘れると running が残る', () => {
  const { occ } = make();
  assert.equal(occ.acquire(P, 'j1').ok, true);
  // ランナーを起動せずに失敗した呼び出し側は「起動していない」と申告して解放する（宣言の無い方式の release では free にならない）
  assert.equal(occ.confirmStopped(P, 'j1', { kind: 'not_started' }).ok, true);
  assert.equal(occ.state(P).state, 'free');
  assert.deepEqual(occ.history(P).at(-1).evidence, 'not_started');
  assert.equal(occ.acquire(P, 'j2').ok, true, '次が通る');
  // 呼び出し側が release を忘れた場合は running のまま（モジュールは勝手に解かない。結線の手順 8.5 の 1・2 で防ぐ）
  assert.deepEqual(codes(occ.acquire(P, 'j3')), [false, 'busy']);
});

test('資源の回収: 履歴は輪（上限つき）。方式の数に上限があり、解放のくり返しで記録が増えない', () => {
  const { c, occ } = make({ historyMax: 5, maxProviders: 3 }, 0);
  for (let i = 0; i < 1000; i += 1) { c.tick(1); occ.acquire(P, `j${i}`, IN_PROC); occ.release(P, `j${i}`, 'succeeded'); }
  assert.equal(occ.history(P).length, 5);
  assert.equal(occ.history(P).at(-1).jobId, 'j999', '新しいものが残る');
  assert.equal(JSON.stringify(occ.snapshot()).length < 2000, true, '写しも増えない');
  for (const id of ['b', 'c']) assert.equal(occ.acquire(id, 'j1').ok, true);
  assert.deepEqual(codes(occ.acquire('d', 'j1')), [false, 'limit'], '4 つ目の方式は拒否');
  assert.equal(occ.size(), 3);
  assert.equal(occ.state('d').state, 'free');
  assert.equal(occ.size(), 3);
  assert.equal(occ.acquire(P, 'again').ok, true, '既存の方式は使える');
});

test('履歴の中身は無害: provider・job の文字種が制限され、長い文字列は入らない', () => {
  const { occ } = make();
  occ.acquire(P, 'j1');
  occ.markTimedOut(P, 'j1');
  occ.confirmStopped(P, 'j1', { kind: 'resource_released', detail: 'GPU メモリ解放を確認' });
  assert.deepEqual(occ.history(P).at(-1), { at: 1000, event: 'stopped', jobId: 'j1', evidence: 'resource_released', detail: 'GPU メモリ解放を確認' });
});

// ---------------------------------------------------------------- 状態 × 操作の網羅（表を試験の中に書いて照合）

// 各状態への入り方。J は占有しているジョブ、O は別のジョブ。
const J = 'job-1';
const O = 'job-2';
const enter = {
  free: () => make(),
  running: () => { const x = make(); x.occ.acquire(P, J); return x; },
  stopping: () => { const x = make(); x.occ.acquire(P, J); x.occ.markTimedOut(P, J); return x; },
  stuck: () => { const x = make(); x.occ.acquire(P, J); x.occ.markTimedOut(P, J); x.c.tick(DEFAULT_LIMITS.stopConfirmMs); return x; },
};
const E = { kind: 'exit' };
const R = { confirmedBy: 'owner', basis: '確認した' };
const OLD = 99; // どの取得にも一致しない古い lease
const ops = {
  'release(古い lease)': (o) => o.raw.release(P, J, OLD, 'succeeded'),
  'markTimedOut(古い lease)': (o) => o.raw.markTimedOut(P, J, OLD),
  'confirmStopped(古い lease)': (o) => o.raw.confirmStopped(P, J, OLD, E),
  'confirmStopped(J, settled)': (o) => o.confirmStopped(P, J, { kind: 'settled' }),
  'confirmStopped(J, not_started)': (o) => o.confirmStopped(P, J, { kind: 'not_started' }),
  'acquire(別)': (o) => o.acquire(P, O),
  'acquire(同じ)': (o) => o.acquire(P, J),
  'release(J)': (o) => o.release(P, J, 'succeeded'),
  'release(O)': (o) => o.release(P, O, 'succeeded'),
  'markTimedOut(J)': (o) => o.markTimedOut(P, J),
  'markTimedOut(O)': (o) => o.markTimedOut(P, O),
  'confirmStopped(J)': (o) => o.confirmStopped(P, J, E),
  'confirmStopped(O)': (o) => o.confirmStopped(P, O, E),
  recover: (o) => o.recover(P, R),
};
// [拒否コード（成功なら null）, 操作後の状態]
const TABLE = {
  free: {
    'acquire(別)': [null, 'running'], 'acquire(同じ)': [null, 'running'],
    'release(J)': ['unknown_job', 'free'], 'release(O)': ['unknown_job', 'free'],
    'markTimedOut(J)': ['unknown_job', 'free'], 'markTimedOut(O)': ['unknown_job', 'free'],
    'confirmStopped(J)': ['unknown_job', 'free'], 'confirmStopped(O)': ['unknown_job', 'free'],
    recover: ['not_stuck', 'free'],
    'release(古い lease)': ['unknown_job', 'free'], 'markTimedOut(古い lease)': ['unknown_job', 'free'], 'confirmStopped(古い lease)': ['unknown_job', 'free'],
    'confirmStopped(J, settled)': ['unknown_job', 'free'], 'confirmStopped(J, not_started)': ['unknown_job', 'free'],
  },
  running: {
    'acquire(別)': ['busy', 'running'], 'acquire(同じ)': ['busy', 'running'],
    'release(J)': ['stopping', 'stopping'], 'release(O)': ['unknown_job', 'running'],
    'markTimedOut(J)': [null, 'stopping'], 'markTimedOut(O)': ['unknown_job', 'running'],
    'confirmStopped(J)': [null, 'free'], 'confirmStopped(O)': ['unknown_job', 'running'],
    recover: ['not_stuck', 'running'],
    'release(古い lease)': ['unknown_job', 'running'], 'markTimedOut(古い lease)': ['unknown_job', 'running'], 'confirmStopped(古い lease)': ['unknown_job', 'running'],
    'confirmStopped(J, settled)': ['bad_input', 'running'], 'confirmStopped(J, not_started)': [null, 'free'],
  },
  stopping: {
    'acquire(別)': ['stopping', 'stopping'], 'acquire(同じ)': ['stopping', 'stopping'],
    'release(J)': ['stopping', 'stopping'], 'release(O)': ['unknown_job', 'stopping'],
    'markTimedOut(J)': [null, 'stopping'], 'markTimedOut(O)': ['unknown_job', 'stopping'],
    'confirmStopped(J)': [null, 'free'], 'confirmStopped(O)': ['unknown_job', 'stopping'],
    recover: ['not_stuck', 'stopping'],
    'release(古い lease)': ['unknown_job', 'stopping'], 'markTimedOut(古い lease)': ['unknown_job', 'stopping'], 'confirmStopped(古い lease)': ['unknown_job', 'stopping'],
    'confirmStopped(J, settled)': ['bad_input', 'stopping'], 'confirmStopped(J, not_started)': [null, 'free'],
  },
  stuck: {
    'acquire(別)': ['stuck', 'stuck'], 'acquire(同じ)': ['stuck', 'stuck'],
    'release(J)': ['stuck', 'stuck'], 'release(O)': ['unknown_job', 'stuck'],
    'markTimedOut(J)': ['stuck', 'stuck'], 'markTimedOut(O)': ['unknown_job', 'stuck'],
    'confirmStopped(J)': ['stuck', 'stuck'], 'confirmStopped(O)': ['unknown_job', 'stuck'],
    recover: [null, 'free'],
    'release(古い lease)': ['unknown_job', 'stuck'], 'markTimedOut(古い lease)': ['unknown_job', 'stuck'], 'confirmStopped(古い lease)': ['unknown_job', 'stuck'],
    'confirmStopped(J, settled)': ['stuck', 'stuck'], 'confirmStopped(J, not_started)': ['stuck', 'stuck'],
  },
};

test('状態 × 操作の全組（4 × 14）が表のとおり', () => {
  let n = 0;
  for (const [from, row] of Object.entries(TABLE)) {
    assert.deepEqual(Object.keys(row).sort(), Object.keys(ops).sort(), `${from}: 表が全操作を含む`);
    for (const [op, [code, to]] of Object.entries(row)) {
      const { occ } = enter[from]();
      assert.equal(occ.state(P).state, from, `${from} への入り方`);
      const r = ops[op](occ);
      assert.deepEqual([from, op, r.ok, r.code ?? null, occ.state(P).state], [from, op, code === null, code, to]);
      assert.equal(r.state.state, to, `${from} × ${op}: 結果に添える状態`);
      n += 1;
    }
  }
  assert.equal(n, 56);
});

// ---------------------------------------------------------------- 模擬ランナーとの組み合わせ

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// GenJobs 相当の薄い呼び出し側（試験用）。acquire → generate → 決着で release。時間切れは呼び出し側が起こす（偽の時計なので実時間を待たない）。
// raw: 素のモジュール（lease を明示で渡す）。opts は acquire への宣言（settlesAfterExit）。done は release の結果で解決する。
function guarded(raw, sim, jobId, opts) {
  const id = sim.descriptor.id;
  const a = raw.acquire(id, jobId, opts);
  if (!a.ok) return { rejected: a.code };
  const ctl = new AbortController();
  const done = sim.generate({ prompt: '猫', image: null, signal: ctl.signal })
    .then(() => raw.release(id, jobId, a.lease, 'succeeded'), () => raw.release(id, jobId, a.lease, 'failed'));
  return { done, lease: a.lease, timeout() { ctl.abort(); return raw.markTimedOut(id, jobId, a.lease); } };
}

test('模擬ランナー（early-settle: 中止で Promise は即拒否、終了は後）+ 占有: release だけでは次が通らず、同時に動くのは最大 1。exit の確認のあとに通る', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'early-settle' });
  const id = sim.descriptor.id;
  const first = guarded(raw, sim, 'j1'); // 宣言なし（既定）
  await settle();
  assert.equal(sim.active, 1);
  first.timeout();
  const released = await first.done; // Promise は拒否で決着し、呼び出し側の finally が release する
  assert.equal(sim.aborted, 1);
  assert.equal(sim.active, 1, 'Promise は決着したが、ランナーはまだ動いている');
  assert.deepEqual(codes(released), [false, 'stopping'], 'release では free にならない');
  assert.equal(raw.state(id).state, 'stopping');
  assert.deepEqual(guarded(raw, sim, 'j2'), { rejected: 'stopping' }, '終了前は次を受け付けない');
  assert.equal(sim.maxActive, 1);
  sim.exit(); // プロセスが終了する
  assert.equal(sim.active, 0);
  assert.equal(raw.state(id).state, 'stopping', '終了しても、確認が来るまで free にならない');
  assert.equal(raw.confirmStopped(id, 'j1', first.lease, { kind: 'exit', detail: '模擬: プロセスの終了' }).ok, true);
  sim.setMode('success');
  const second = guarded(raw, sim, 'j2');
  assert.ok(second.done, '確認のあとは次が始まる');
  // 宣言の無い方式は、成功の決着でも終了の確認まで占有を保つ
  assert.deepEqual(codes(await second.done), [false, 'stopping']);
  assert.equal(sim.maxActive, 1, '同時に動いたのは最大 1');
  assert.equal(raw.confirmStopped(id, 'j2', second.lease, { kind: 'exit' }).ok, true);
  assert.equal(raw.state(id).state, 'free');
});

// 独立 QA の P1-b の形: 呼び出し側が中止の listener の中で同期に決着を扱い、release が markTimedOut より先に届く
test('模擬ランナー（early-settle）+ 占有: 中止の listener の中で同期に release が届いても（markTimedOut より先）、終了前に次は始まらず maxActive は 1', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'early-settle' });
  const id = sim.descriptor.id;
  const a = raw.acquire(id, 'j1');
  const ctl = new AbortController();
  const order = [];
  ctl.signal.addEventListener('abort', () => { order.push(['release', raw.release(id, 'j1', a.lease, 'failed').code]); }, { once: true });
  const run = sim.generate({ prompt: '猫', image: null, signal: ctl.signal }).catch(() => {});
  await settle();
  ctl.abort();
  order.push(['markTimedOut', raw.markTimedOut(id, 'j1', a.lease).ok]);
  assert.deepEqual(order, [['release', 'stopping'], ['markTimedOut', true]], 'release が先に届いている');
  assert.deepEqual(guarded(raw, sim, 'j2'), { rejected: 'stopping' });
  await run;
  assert.equal(sim.active, 1, 'ランナーはまだ動いている');
  assert.deepEqual(guarded(raw, sim, 'j2'), { rejected: 'stopping' });
  sim.exit();
  assert.equal(raw.confirmStopped(id, 'j1', a.lease, { kind: 'exit' }).ok, true);
  sim.setMode('success');
  assert.ok(guarded(raw, sim, 'j2').done);
  assert.equal(sim.maxActive, 1);
});

// 独立 QA の P1-a の形: 中止ではない失敗（異常終了の検知・RSS 超過・起動の時間切れ）で、決着が終了より先に届く
test('模擬ランナー（crash、宣言なし）+ 占有: 失敗の決着だけでは次が始まらない。exit の確認のあとに通る', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'crash' });
  const id = sim.descriptor.id;
  const first = guarded(raw, sim, 'j1');
  assert.deepEqual(codes(await first.done), [false, 'stopping']);
  assert.deepEqual(guarded(raw, sim, 'j2'), { rejected: 'stopping' });
  assert.equal(raw.confirmStopped(id, 'j1', first.lease, { kind: 'exit' }).ok, true);
  assert.ok(guarded(raw, sim, 'j2').done);
});

test('模擬ランナー（early-settle）+ 占有: 終了の確認が来なければ stuck。release が来ても、exit が起きても自動では解けない。recover のあとだけ再開', async () => {
  const { c, raw } = make();
  const sim = createLocalSimProvider({ mode: 'early-settle' });
  const id = sim.descriptor.id;
  const first = guarded(raw, sim, 'j1');
  await settle();
  first.timeout();
  await first.done;
  c.tick(DEFAULT_LIMITS.stopConfirmMs);
  for (const j of ['j2', 'j3']) assert.deepEqual(guarded(raw, sim, j), { rejected: 'stuck' });
  assert.deepEqual(codes(raw.release(id, 'j1', first.lease, 'failed')), [false, 'stuck']);
  sim.exit(); // プロセスは終了したが、確認が期限内に来なかった
  assert.equal(raw.state(id).state, 'stuck');
  assert.deepEqual(codes(raw.confirmStopped(id, 'j1', first.lease, { kind: 'exit' })), [false, 'stuck'], '期限後の確認でも自動では解かない');
  assert.equal(sim.maxActive, 1);
  assert.equal(raw.recover(id, { confirmedBy: 'owner', basis: '模擬: プロセスが無いことを確認' }).ok, true);
  sim.setMode('success');
  assert.equal((await guarded(raw, sim, 'j4', IN_PROC).done).ok, true);
  assert.equal(sim.maxActive, 1);
});

test('模擬ランナー（early-settle）に settlesAfterExit を誤って宣言すると、終了前に free になる（宣言の責任は呼び出し側。既定 false が安全側であることの対）', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'early-settle' });
  const first = guarded(raw, sim, 'j1', IN_PROC);
  await settle();
  first.timeout();
  assert.equal((await first.done).ok, true);
  assert.equal(sim.active, 1);
  const second = guarded(raw, sim, 'j2', IN_PROC);
  assert.ok(second.done, '誤った宣言では、動いたまま次が始まる');
  await settle();
  assert.equal(sim.maxActive, 2);
  second.timeout(); sim.exit(); await second.done;
});

test('模擬ランナー（ignore-abort）+ 占有: 時間切れのあとも終了まで次を拒否し、同時に動くのは最大 1。現状固定の試験（2 つ動きうる）の対', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'ignore-abort' });
  const first = guarded(raw, sim, 'j1', IN_PROC);
  await settle();
  assert.equal(sim.active, 1);
  first.timeout();
  assert.equal(sim.ignoredAbort, 1, 'ランナーは中止を受け取ったが無視した');
  assert.equal(sim.active, 1, '時間切れのあともランナーは動いたまま');
  assert.deepEqual(guarded(raw, sim, 'j2', IN_PROC), { rejected: 'stopping' }, '動いたままなので次は始まらない');
  assert.equal(sim.maxActive, 1);
  sim.release(); // ランナーが決着する
  await first.done;
  assert.equal(sim.active, 0);
  sim.setMode('success');
  const second = guarded(raw, sim, 'j2', IN_PROC);
  assert.ok(second.done, '終了の確認のあとは次が始まる');
  await second.done;
  assert.equal(sim.maxActive, 1);
  assert.equal(raw.state(sim.descriptor.id).state, 'free');
});

test('模擬ランナー + 占有: 決着が来ない（終了不能）と stuck になり、ランナーが動いたままでも後続を拒否し続ける。recover のあとだけ再開', async () => {
  const { c, raw } = make();
  const sim = createLocalSimProvider({ mode: 'ignore-abort' });
  const first = guarded(raw, sim, 'j1', IN_PROC);
  await settle();
  first.timeout();
  c.tick(DEFAULT_LIMITS.stopConfirmMs + 1);
  for (let i = 2; i < 6; i += 1) assert.deepEqual(guarded(raw, sim, `j${i}`, IN_PROC), { rejected: 'stuck' });
  assert.equal(sim.active, 1);
  assert.equal(sim.maxActive, 1, '拒否し続けるので同時には動かない');
  assert.equal(sim.calls, 1, '拒否されたジョブはランナーを呼ばない');
  sim.release(); await first.done; // 遅れた決着。自動では解放しない
  assert.equal(raw.state(sim.descriptor.id).state, 'stuck');
  assert.deepEqual(guarded(raw, sim, 'j9', IN_PROC), { rejected: 'stuck' });
  raw.recover(sim.descriptor.id, { confirmedBy: 'owner', basis: '模擬: ランナーが終了したことを確認' });
  sim.setMode('success');
  await guarded(raw, sim, 'j10', IN_PROC).done;
  assert.equal(sim.maxActive, 1);
});

test('模擬ランナー + 占有: hang（中止に従う）と crash でも占有が残らず、次が通る。再起動（restore）後は stuck で拒否', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'hang' });
  const a = guarded(raw, sim, 'j1', IN_PROC);
  await settle();
  a.timeout();
  await a.done;
  assert.equal(sim.aborted, 1);
  assert.equal(raw.state(sim.descriptor.id).state, 'free', '中止に従えば決着が確認され、free に戻る');
  sim.setMode('crash');
  await guarded(raw, sim, 'j2', IN_PROC).done;
  assert.equal(raw.state(sim.descriptor.id).state, 'free', '異常終了のあとも free（既存の失敗経路と同じ）');
  // 実行中に再起動した想定
  sim.setMode('ignore-abort');
  const b = guarded(raw, sim, 'j3', IN_PROC);
  await settle();
  const snap = JSON.parse(JSON.stringify(raw.snapshot()));
  const { raw: after } = make();
  after.restore(snap);
  assert.deepEqual(guarded(after, sim, 'j4', IN_PROC), { rejected: 'stuck' }, '再起動後は動いたままのランナーと重ならない');
  assert.equal(sim.maxActive, 1);
  sim.release(); await b.done;
});

test('模擬ランナー + 占有: crash・oom・corrupt・too-many-faces・extreme-size の決着のあとも占有が残らず、次が通る（生成の失敗は occupancy では release の outcome の違いだけ）', async () => {
  const { raw } = make();
  const sim = createLocalSimProvider({ mode: 'crash' });
  for (const mode of ['crash', 'oom', 'corrupt', 'too-many-faces', 'extreme-size']) {
    sim.setMode(mode);
    const r = await guarded(raw, sim, `j-${mode}`, IN_PROC).done;
    assert.equal(r.ok, true, mode);
    assert.equal(raw.state(sim.descriptor.id).state, 'free', `${mode} のあとは free`);
    assert.equal(sim.active, 0, mode);
  }
  sim.setMode('success');
  assert.equal((await guarded(raw, sim, 'next', IN_PROC).done).ok, true, '最後に成功も通る');
  assert.equal(sim.maxActive, 1);
  const outcomes = raw.history(sim.descriptor.id).filter((h) => h.event === 'released').map((h) => h.outcome);
  assert.deepEqual(outcomes, ['failed', 'failed', 'succeeded', 'succeeded', 'succeeded', 'succeeded'], 'crash・oom は failed、出力の不正は生成の側で扱うので Promise は成功');
});

// ---------------------------------------------------------------- 結線の契約（独立 QA の P2・P3 への対応。製品には未結線）

test('拒否の応答は、占有していない呼び出しに、占有中のジョブの ID を渡さない（state() は操作者向けに ID を返す）', () => {
  for (const enter of ['running', 'stopping', 'stuck']) {
    const { c, raw } = make();
    const a = raw.acquire(P, 'secret-job');
    if (enter !== 'running') raw.markTimedOut(P, 'secret-job', a.lease);
    if (enter === 'stuck') c.tick(DEFAULT_LIMITS.stopConfirmMs);
    const rejections = [
      raw.acquire(P, 'other'),
      raw.release(P, 'other', 1, 'failed'),
      raw.markTimedOut(P, 'other', 1),
      raw.confirmStopped(P, 'other', 1, { kind: 'exit' }),
      raw.release(P, 'other', 999, 'failed'),
      raw.release(P, 'other', 0, 'failed'), // 不正な lease（bad_input）
      raw.markStarted(P, 'other', 1),
    ];
    for (const r of rejections) {
      assert.equal(r.ok, false);
      assert.equal(r.state.jobId, null, `${enter}: ${r.code}`);
      assert.equal(r.state.state, enter);
      assert.ok(!JSON.stringify(r).includes('secret-job'), JSON.stringify(r));
      assert.ok(Object.isFrozen(r.state));
    }
    // 自分のジョブへの応答（古い lease でも jobId が同じ）と state() には ID が入る
    assert.equal(raw.release(P, 'secret-job', a.lease + 5, 'failed').state.jobId, 'secret-job');
    assert.equal(raw.state(P).jobId, 'secret-job');
  }
});

test('requireRestore: restore が成功するまで acquire は not_restored。失敗した restore では解けず、正しい写し（空でもよい）で解ける', () => {
  assert.throws(() => createOccupancy({ now: () => 0, requireRestore: 'yes' }), /requireRestore/);
  let t = 0;
  const occ = createOccupancy({ now: () => t, requireRestore: true, limits: { maxProviders: 1 } });
  assert.deepEqual(codes(occ.acquire(P, 'j1')), [false, 'not_restored']);
  assert.equal(occ.size(), 0, '拒否で記録を作らない');
  // 失敗する restore: 壊れた写し・上限を超える写し
  assert.deepEqual(occ.restore({ version: 99, providers: {} }), { ok: false, code: 'bad_input' });
  const stuck = { state: 'stuck', jobId: 'old', since: 0, stopDeadline: null, stuckReason: 'restart', history: [] };
  assert.deepEqual(occ.restore({ version: 1, providers: { a: stuck, b: stuck } }), { ok: false, code: 'limit' });
  assert.deepEqual(codes(occ.acquire(P, 'j1')), [false, 'not_restored'], '失敗のあとも受け付けない');
  // 前回の stuck を持つ正しい写し: 受け付けは始まるが、その方式は stuck のまま
  assert.deepEqual(occ.restore({ version: 1, providers: { [P]: stuck } }), { ok: true });
  assert.deepEqual(codes(occ.acquire(P, 'j1')), [false, 'stuck']);
  // 空の写しでの初回の起動
  const fresh = createOccupancy({ now: () => t, requireRestore: true });
  assert.deepEqual(fresh.restore({ version: 1, providers: {} }), { ok: true });
  assert.equal(fresh.acquire(P, 'j1').ok, true);
  // 既定（requireRestore なし）は従来どおり
  assert.equal(createOccupancy({ now: () => t }).acquire(P, 'j1').ok, true);
});

test('abandon: running・stopping の取り残しを stuck にする（free にはしない）。recover のあとだけ再開。証跡が履歴と写しに残る', () => {
  for (const enter of ['running', 'stopping']) {
    const { c, raw } = make(undefined, 500);
    const a = raw.acquire(P, 'lost');
    if (enter === 'stopping') raw.markTimedOut(P, 'lost', a.lease);
    c.tick(7);
    assert.deepEqual(codes(raw.abandon(P, { confirmedBy: '', basis: 'x' })), [false, 'bad_input']);
    assert.deepEqual(codes(raw.abandon(P, { confirmedBy: 'owner' })), [false, 'bad_input']);
    assert.equal(raw.state(P).state, enter, '不正な入力で状態は変わらない');
    const r = raw.abandon(P, { confirmedBy: 'owner', basis: '呼び出し側が応答しない' });
    assert.deepEqual([r.ok, r.state.state, r.state.stuckReason, r.state.jobId], [true, 'stuck', 'abandoned', 'lost']);
    assert.deepEqual(raw.history(P).at(-1), { at: 507, event: 'abandoned', jobId: 'lost', from: enter, confirmedBy: 'owner', basis: '呼び出し側が応答しない' });
    assert.deepEqual(codes(raw.acquire(P, 'next')), [false, 'stuck'], 'abandon だけでは次は通らない');
    // 遅れて届いた決着・終了の確認でも自動では解けない
    assert.deepEqual(codes(raw.release(P, 'lost', a.lease, 'failed')), [false, 'stuck']);
    assert.deepEqual(codes(raw.confirmStopped(P, 'lost', a.lease, { kind: 'exit' })), [false, 'stuck']);
    assert.deepEqual(codes(raw.abandon(P, { confirmedBy: 'owner', basis: 'もう一度' })), [false, 'stuck']);
    // 写しを経由しても理由が残る
    const copy = createOccupancy({ now: () => 9000 });
    assert.deepEqual(copy.restore(JSON.parse(JSON.stringify(raw.snapshot()))), { ok: true });
    assert.deepEqual([copy.state(P).state, copy.state(P).stuckReason], ['stuck', 'abandoned']);
    assert.equal(raw.recover(P, { confirmedBy: 'owner', basis: 'プロセスが無いことを確認' }).ok, true);
    assert.equal(raw.acquire(P, 'next').ok, true);
  }
  const { raw } = make();
  assert.deepEqual(codes(raw.abandon(P, { confirmedBy: 'owner', basis: 'x' })), [false, 'not_held'], '記録の無い方式');
  const a = raw.acquire(P, 'j', IN_PROC); raw.release(P, 'j', a.lease, 'succeeded');
  assert.deepEqual(codes(raw.abandon(P, { confirmedBy: 'owner', basis: 'x' })), [false, 'not_held'], 'free');
  assert.equal(raw.size(), 1);
});

// 件ごとの「子の行き先」の知らせ（docs/phase7b-local-gen.md 8.7 の案 A）の契約を、偽のプールで固定する。
// 偽のプールは server/tasks/pool.js と同じ形で動く: 割り当ての前の拒否（子に渡らない）／dispatch（子へ送る）／finish（決着。子は使い回す）／
// discard（拒否 → kill。close は後から来る）／replace（割り当て済みで未送信の件を残したまま、古い子を kill して取り替える）。
// 製品の pool.js は変更していない。知らせは件ごとに 1 回だけ: not_started（子に渡らなかった）/ retained（子を使い回した）/ exited（その件を送った子が終了した）。
function fakePool() {
  const pool = { alive: 0, maxAlive: 0 };
  pool.run = ({ onDispatch, onDisposition } = {}) => {
    const job = { dispatched: false, told: false };
    const promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    promise.catch(() => {});
    const tell = (kind) => { if (job.told) return; job.told = true; onDisposition?.({ kind }); };
    /** 子へ件を送る。ここから子が動く。 */
    job.dispatch = () => { job.dispatched = true; pool.alive += 1; pool.maxAlive = Math.max(pool.maxAlive, pool.alive); onDispatch?.(); };
    /** 割り当ての前の拒否（待ち行列が満杯など）。子に渡っていない。 */
    job.rejectBeforeDispatch = (error) => { job.reject(error); tell('not_started'); };
    /** 決着（成功・失敗）。子は使い回す（close は来ない）。 */
    job.finish = (error) => { pool.alive -= 1; if (error) job.reject(error); else job.resolve(); tell('retained'); };
    /** 異常のあった子を捨てる: 先に拒否し、終了（close）は後から来る。 */
    job.discard = (error) => { job.reject(error); };
    job.close = () => { if (!job.dispatched || job.closed) return; job.closed = true; pool.alive -= 1; tell('exited'); };
    /** 未送信の件を残したまま、古い子を取り替える。古い子の close は、この件の知らせにしない。 */
    job.replaceWorkerBeforeDispatch = () => { /* 古い子の close。件は未送信なので何も知らせない */ };
    return { promise, job };
  };
  return pool;
}
const EVIDENCE_OF = { not_started: 'not_started', retained: 'resource_released', exited: 'exit' };
/** 結線の参照の形: acquire → run（dispatch で markStarted、知らせで confirmStopped）→ 決着で release。時間切れは markTimedOut。 */
function wired(raw, pool, jobId) {
  const a = raw.acquire(P, jobId);
  if (!a.ok) return { rejected: a.code };
  const log = [];
  const { promise, job } = pool.run({
    onDispatch: () => { raw.markStarted(P, jobId, a.lease); },
    onDisposition: ({ kind }) => { const r = raw.confirmStopped(P, jobId, a.lease, { kind: EVIDENCE_OF[kind] }); log.push([kind, r.ok ? true : r.code]); },
  });
  const done = promise.then(() => { log.push(['release', raw.release(P, jobId, a.lease, 'succeeded').code ?? null]); }, () => { log.push(['release', raw.release(P, jobId, a.lease, 'failed').code ?? null]); });
  return { job, done, log, lease: a.lease, timeout: () => raw.markTimedOut(P, jobId, a.lease) };
}
const next = (raw, pool, jobId = 'j2') => { const w = wired(raw, pool, jobId); if (w.job) w.job.dispatch(); return w.job ? 'started' : w.rejected; };

test('件ごとの知らせ（偽のプール）: 捨てた子・時間切れ・終了が先・終了が来ない・使い回し（成功と失敗）・渡る前の拒否・未送信での取り替え、のどれでも同時に動くのは 1 つで、正当な失敗で詰まらない', async () => {
  const start = () => { const { c, raw } = make(); const pool = fakePool(); const first = wired(raw, pool, 'j1'); return { c, raw, pool, first }; };
  // 1. 拒否 → 後から close（discard の順）
  {
    const { raw, pool, first } = start(); first.job.dispatch();
    first.job.discard(new Error('異常終了')); await first.done;
    assert.equal(next(raw, pool), 'stopping', '拒否のあと、close の前は次を始めない');
    first.job.close();
    assert.deepEqual(first.log, [['release', 'stopping'], ['exited', true]]);
    assert.equal(next(raw, pool), 'started');
    assert.equal(pool.maxAlive, 1);
  }
  // 2. 時間切れ → 拒否 → close
  {
    const { raw, pool, first } = start(); first.job.dispatch();
    first.timeout(); first.job.discard(new Error('時間切れ')); await first.done;
    assert.equal(next(raw, pool), 'stopping');
    first.job.close();
    assert.equal(next(raw, pool), 'started');
    assert.equal(pool.maxAlive, 1);
  }
  // 3. close が拒否より先（子が先に落ちた）: free になり、遅れた release は次のジョブに効かない
  {
    const { raw, pool, first } = start(); first.job.dispatch();
    first.job.close();
    assert.equal(next(raw, pool), 'started');
    first.job.discard(new Error('異常終了')); await first.done;
    assert.deepEqual(first.log, [['exited', true], ['release', 'unknown_job']]);
    assert.deepEqual([raw.state(P).state, raw.state(P).jobId], ['running', 'j2']);
    assert.equal(pool.maxAlive, 1);
  }
  // 4. close が来ない（kill の失敗）: stuck。知らせが期限の後に届いても自動では解けない
  {
    const { c, raw, pool, first } = start(); first.job.dispatch();
    first.job.discard(new Error('異常終了')); await first.done;
    c.tick(DEFAULT_LIMITS.stopConfirmMs);
    assert.equal(next(raw, pool), 'stuck');
    first.job.close();
    assert.deepEqual(first.log.at(-1), ['exited', 'stuck']);
    assert.equal(next(raw, pool), 'stuck');
    assert.equal(pool.maxAlive, 1);
  }
  // 5・6. 子を使い回す決着（成功・失敗）: プールが retained を知らせ、資源の解放として受け取る。失敗でも詰まらない
  for (const error of [null, new Error('task_failed')]) {
    const { c, raw, pool, first } = start(); first.job.dispatch();
    first.job.finish(error); await first.done;
    assert.deepEqual(first.log.map((x) => x[0]).sort(), ['release', 'retained']);
    c.tick(DEFAULT_LIMITS.stopConfirmMs * 2);
    assert.equal(raw.state(P).state, 'free', '時間が経っても stuck にならない');
    assert.equal(next(raw, pool), 'started');
    assert.equal(pool.maxAlive, 1);
  }
  // 7. 子に渡る前の拒否（待ち行列が満杯など）: not_started で解放。子は動いていない
  {
    const { c, raw, pool, first } = start();
    first.job.rejectBeforeDispatch(new Error('busy')); await first.done;
    assert.deepEqual(first.log.map((x) => x[0]).sort(), ['not_started', 'release']);
    c.tick(DEFAULT_LIMITS.stopConfirmMs * 2);
    assert.equal(raw.state(P).state, 'free');
    assert.equal(next(raw, pool), 'started');
    assert.equal(pool.maxAlive, 1);
  }
  // 8. 未送信のまま古い子を取り替える: 古い子の close では解放されない（実行中に次が通らない）
  {
    const { raw, pool, first } = start();
    first.job.replaceWorkerBeforeDispatch();
    assert.equal(raw.state(P).state, 'running');
    first.job.dispatch();
    assert.equal(next(raw, pool), 'busy');
    first.job.finish(null); await first.done;
    assert.equal(next(raw, pool), 'started');
    assert.equal(pool.maxAlive, 1);
  }
  // 9. 送った後は、not_started と申告しても解放されない（起動後の失敗を「起動していない」にできない）
  {
    const { raw, pool, first } = start(); first.job.dispatch();
    assert.deepEqual(codes(raw.confirmStopped(P, 'j1', first.lease, { kind: 'not_started' })), [false, 'started']);
    assert.equal(next(raw, pool), 'busy');
    first.job.discard(new Error('同期の例外')); await first.done;
    assert.deepEqual(codes(raw.confirmStopped(P, 'j1', first.lease, { kind: 'not_started' })), [false, 'started']);
    assert.equal(next(raw, pool), 'stopping');
    assert.equal(pool.maxAlive, 1);
  }
});

test('markStarted: 自分のジョブ・lease だけ。stuck では拒否。次の取得では起動の記録が持ち越されない。復元した記録は not_started を受け付けない', () => {
  const { c, raw } = make();
  const a = raw.acquire(P, 'j1');
  assert.deepEqual(codes(raw.markStarted(P, 'other', a.lease)), [false, 'unknown_job']);
  assert.deepEqual(codes(raw.markStarted(P, 'j1', a.lease + 1)), [false, 'unknown_job']);
  assert.equal(raw.confirmStopped(P, 'j1', a.lease, { kind: 'not_started' }).ok, true, '記録の前は申告できる');
  const b = raw.acquire(P, 'j1');
  assert.equal(raw.markStarted(P, 'j1', b.lease).ok, true);
  assert.equal(raw.markStarted(P, 'j1', b.lease).ok, true, '冪等');
  assert.deepEqual(codes(raw.confirmStopped(P, 'j1', b.lease, { kind: 'not_started' })), [false, 'started']);
  assert.equal(raw.confirmStopped(P, 'j1', b.lease, { kind: 'exit' }).ok, true);
  const d = raw.acquire(P, 'j1');
  assert.equal(raw.confirmStopped(P, 'j1', d.lease, { kind: 'not_started' }).ok, true, '前の取得の記録を持ち越さない');
  const e = raw.acquire(P, 'j1'); raw.markTimedOut(P, 'j1', e.lease); c.tick(DEFAULT_LIMITS.stopConfirmMs);
  assert.deepEqual(codes(raw.markStarted(P, 'j1', e.lease)), [false, 'stuck']);
  assert.deepEqual(codes(raw.confirmStopped(P, 'j1', e.lease, { kind: 'not_started' })), [false, 'stuck'], 'stuck を解く経路は recover だけ');
});

// 参照の模型との照合（種つきの乱数。決定論的）。模型は「終了が確認されていないランナー」を 1 つだけ覚え、取得が通った時点で残っていれば違反。
test('参照の模型との照合（2,000 回 × 100 操作）: 終了の確認・復旧の前に次の取得が通らない。宣言なしの release・settled・起動後の not_started では解放されない', () => {
  let seed = 20261219;
  const rnd = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  let violations = 0; let acquired = 0; let freed = 0;
  for (let run = 0; run < 2000; run += 1) {
    let t = 0;
    const occ = createOccupancy({ now: () => t, limits: { stopConfirmMs: 50 } });
    let alive = null; const jobs = [];
    const gone = (job) => { freed += 1; if (alive === job) alive = null; };
    for (let step = 0; step < 100; step += 1) {
      t += rnd(30);
      const op = rnd(9); const job = jobs.length ? jobs[rnd(jobs.length)] : null;
      if (op === 0) {
        const declared = rnd(4) === 0; const id = `j${rnd(3)}`;
        const r = occ.acquire('p', id, declared ? { settlesAfterExit: true } : undefined);
        if (r.ok) { acquired += 1; if (alive) violations += 1; alive = { id, lease: r.lease, declared, started: false }; jobs.push(alive); }
      } else if (!job) continue;
      else if (op === 1) { const r = occ.release('p', job.id, job.lease, rnd(2) ? 'failed' : 'succeeded'); if (r.ok) { if (!job.declared) violations += 1; gone(job); } }
      else if (op === 2) occ.markTimedOut('p', job.id, job.lease, { reason: rnd(2) ? 'timeout' : 'cancel' });
      else if (op === 3) { if (occ.markStarted('p', job.id, job.lease).ok) job.started = true; }
      else if (op === 4) {
        const kind = ['exit', 'resource_released', 'settled', 'not_started'][rnd(4)];
        const before = occ.state('p').state;
        const r = occ.confirmStopped('p', job.id, job.lease, { kind });
        if (r.ok) { if ((kind === 'settled' && !job.declared) || (kind === 'not_started' && job.started) || before === 'stuck') violations += 1; gone(job); }
      } else if (op === 5) { const before = occ.state('p').state; const r = occ.recover('p', { confirmedBy: 'o', basis: 'b' }); if (r.ok) { if (before !== 'stuck') violations += 1; alive = null; } }
      else if (op === 6) { const r = occ.abandon('p', { confirmedBy: 'o', basis: 'b' }); if (r.ok && occ.state('p').state !== 'stuck') violations += 1; }
      else occ.state('p');
    }
  }
  assert.equal(violations, 0);
  assert.ok(acquired > 5000 && freed > 1000, `照合が空回りしていない（取得 ${acquired}・解放 ${freed}）`);
});
