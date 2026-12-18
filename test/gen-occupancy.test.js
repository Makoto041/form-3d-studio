// 方式ごとの占有の状態機械（server/gen/occupancy.js。製品には未結線）の試験。偽の時計・決定論的・外部通信なし。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOccupancy, DEFAULT_LIMITS } from '../server/gen/occupancy.js';
import { createLocalSimProvider } from './local-sim.fixture.js';

const clock = (t = 1000) => { const c = { t, now: () => c.t, tick(ms) { c.t += ms; } }; return c; };
const make = (limits, t) => { const c = clock(t); return { c, occ: createOccupancy({ now: c.now, limits }) }; };
const P = 'local-sim';
const codes = (r) => [r.ok, r.code];

test('設定: now が無い・未知の limits・範囲外は作成時に拒否', () => {
  assert.throws(() => createOccupancy({}), /now/);
  assert.throws(() => createOccupancy({ now: () => 0, limits: { x: 1 } }), /未知/);
  assert.throws(() => createOccupancy({ now: () => 0, limits: { historyMax: 0 } }), /範囲外/);
  assert.throws(() => createOccupancy({ now: () => 0, limits: { stopConfirmMs: 1.5 } }), /範囲外/);
});

test('正常系: acquire → running → release で free。失敗でも free', () => {
  const { occ } = make();
  assert.equal(occ.state(P).state, 'free');
  assert.deepEqual(codes(occ.acquire(P, 'j1')), [true, undefined]);
  assert.deepEqual([occ.state(P).state, occ.state(P).jobId], ['running', 'j1']);
  assert.deepEqual(codes(occ.release(P, 'j1', 'succeeded')), [true, undefined]);
  assert.equal(occ.state(P).state, 'free');
  occ.acquire(P, 'j2');
  assert.equal(occ.release(P, 'j2', 'failed').ok, true);
  assert.equal(occ.acquire(P, 'j3').ok, true);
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

test('stopping 中の同じジョブの release は終了の確認（Promise の決着）として free にする', () => {
  const { occ } = make();
  occ.acquire(P, 'j1');
  occ.markTimedOut(P, 'j1', { reason: 'cancel' });
  assert.equal(occ.release(P, 'j1', 'failed').ok, true);
  assert.equal(occ.state(P).state, 'free');
  const h = occ.history(P);
  assert.deepEqual(h.map((e) => e.event), ['acquired', 'stop_requested', 'stopped']);
  assert.deepEqual([h[1].reason, h[2].evidence], ['cancel', 'settled']);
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
  occ.acquire(P, 'j1');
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
  a.occ.acquire('done', 'j3'); a.occ.release('done', 'j3', 'succeeded');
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

test('restore: 不正な写しは拒否し、既存の状態を変えない（未知のキー・型違い・不整合・上限超過）', () => {
  const { occ } = make();
  occ.acquire(P, 'j1');
  const good = occ.snapshot();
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
    assert.deepEqual([occ.state(P).state, occ.state(P).jobId], ['running', 'j1'], `bad ${i}: 状態は変わらない`);
  }
  const small = createOccupancy({ now: () => 0, limits: { maxProviders: 1 } });
  const two = { version: 1, providers: { a: { state: 'free', jobId: null, since: 0, stopDeadline: null, stuckReason: null, history: [] }, b: { state: 'free', jobId: null, since: 0, stopDeadline: null, stuckReason: null, history: [] } } };
  assert.deepEqual(small.restore(two), { ok: false, code: 'limit' });
});

test('資源の回収: 履歴は輪（上限つき）。方式の数に上限があり、解放のくり返しで記録が増えない', () => {
  const { c, occ } = make({ historyMax: 5, maxProviders: 3 }, 0);
  for (let i = 0; i < 1000; i += 1) { c.tick(1); occ.acquire(P, `j${i}`); occ.release(P, `j${i}`, 'succeeded'); }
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
const ops = {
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
  },
  running: {
    'acquire(別)': ['busy', 'running'], 'acquire(同じ)': ['busy', 'running'],
    'release(J)': [null, 'free'], 'release(O)': ['unknown_job', 'running'],
    'markTimedOut(J)': [null, 'stopping'], 'markTimedOut(O)': ['unknown_job', 'running'],
    'confirmStopped(J)': ['not_stopping', 'running'], 'confirmStopped(O)': ['unknown_job', 'running'],
    recover: ['not_stuck', 'running'],
  },
  stopping: {
    'acquire(別)': ['stopping', 'stopping'], 'acquire(同じ)': ['stopping', 'stopping'],
    'release(J)': [null, 'free'], 'release(O)': ['unknown_job', 'stopping'],
    'markTimedOut(J)': [null, 'stopping'], 'markTimedOut(O)': ['unknown_job', 'stopping'],
    'confirmStopped(J)': [null, 'free'], 'confirmStopped(O)': ['unknown_job', 'stopping'],
    recover: ['not_stuck', 'stopping'],
  },
  stuck: {
    'acquire(別)': ['stuck', 'stuck'], 'acquire(同じ)': ['stuck', 'stuck'],
    'release(J)': ['stuck', 'stuck'], 'release(O)': ['unknown_job', 'stuck'],
    'markTimedOut(J)': ['stuck', 'stuck'], 'markTimedOut(O)': ['unknown_job', 'stuck'],
    'confirmStopped(J)': ['stuck', 'stuck'], 'confirmStopped(O)': ['unknown_job', 'stuck'],
    recover: [null, 'free'],
  },
};

test('状態 × 操作の全組（4 × 9）が表のとおり', () => {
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
  assert.equal(n, 36);
});

// ---------------------------------------------------------------- 模擬ランナーとの組み合わせ

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// GenJobs 相当の薄い呼び出し側（試験用）。acquire → generate → 決着で release。時間切れは呼び出し側が起こす（偽の時計なので実時間を待たない）。
function guarded(occ, sim, jobId) {
  const a = occ.acquire(sim.descriptor.id, jobId);
  if (!a.ok) return { rejected: a.code };
  const ctl = new AbortController();
  const done = sim.generate({ prompt: '猫', image: null, signal: ctl.signal })
    .then(() => occ.release(sim.descriptor.id, jobId, 'succeeded'), () => occ.release(sim.descriptor.id, jobId, 'failed'));
  return { done, timeout() { ctl.abort(); return occ.markTimedOut(sim.descriptor.id, jobId); } };
}

test('模擬ランナー（ignore-abort）+ 占有: 時間切れのあとも終了まで次を拒否し、同時に動くのは最大 1。現状固定の試験（2 つ動きうる）の対', async () => {
  const { occ } = make();
  const sim = createLocalSimProvider({ mode: 'ignore-abort' });
  const first = guarded(occ, sim, 'j1');
  await settle();
  assert.equal(sim.active, 1);
  first.timeout();
  assert.equal(sim.ignoredAbort, 1, 'ランナーは中止を受け取ったが無視した');
  assert.equal(sim.active, 1, '時間切れのあともランナーは動いたまま');
  assert.deepEqual(guarded(occ, sim, 'j2'), { rejected: 'stopping' }, '動いたままなので次は始まらない');
  assert.equal(sim.maxActive, 1);
  sim.release(); // ランナーが決着する
  await first.done;
  assert.equal(sim.active, 0);
  sim.setMode('success');
  const second = guarded(occ, sim, 'j2');
  assert.ok(second.done, '終了の確認のあとは次が始まる');
  await second.done;
  assert.equal(sim.maxActive, 1);
  assert.equal(occ.state(sim.descriptor.id).state, 'free');
});

test('模擬ランナー + 占有: 決着が来ない（終了不能）と stuck になり、ランナーが動いたままでも後続を拒否し続ける。recover のあとだけ再開', async () => {
  const { c, occ } = make();
  const sim = createLocalSimProvider({ mode: 'ignore-abort' });
  const first = guarded(occ, sim, 'j1');
  await settle();
  first.timeout();
  c.tick(DEFAULT_LIMITS.stopConfirmMs + 1);
  for (let i = 2; i < 6; i += 1) assert.deepEqual(guarded(occ, sim, `j${i}`), { rejected: 'stuck' });
  assert.equal(sim.active, 1);
  assert.equal(sim.maxActive, 1, '拒否し続けるので同時には動かない');
  assert.equal(sim.calls, 1, '拒否されたジョブはランナーを呼ばない');
  sim.release(); await first.done; // 遅れた決着。自動では解放しない
  assert.equal(occ.state(sim.descriptor.id).state, 'stuck');
  assert.deepEqual(guarded(occ, sim, 'j9'), { rejected: 'stuck' });
  occ.recover(sim.descriptor.id, { confirmedBy: 'owner', basis: '模擬: ランナーが終了したことを確認' });
  sim.setMode('success');
  await guarded(occ, sim, 'j10').done;
  assert.equal(sim.maxActive, 1);
});

test('模擬ランナー + 占有: hang（中止に従う）と crash でも占有が残らず、次が通る。再起動（restore）後は stuck で拒否', async () => {
  const { occ } = make();
  const sim = createLocalSimProvider({ mode: 'hang' });
  const a = guarded(occ, sim, 'j1');
  await settle();
  a.timeout();
  await a.done;
  assert.equal(sim.aborted, 1);
  assert.equal(occ.state(sim.descriptor.id).state, 'free', '中止に従えば決着が確認され、free に戻る');
  sim.setMode('crash');
  await guarded(occ, sim, 'j2').done;
  assert.equal(occ.state(sim.descriptor.id).state, 'free', '異常終了のあとも free（既存の失敗経路と同じ）');
  // 実行中に再起動した想定
  sim.setMode('ignore-abort');
  const b = guarded(occ, sim, 'j3');
  await settle();
  const snap = JSON.parse(JSON.stringify(occ.snapshot()));
  const { occ: after } = make();
  after.restore(snap);
  assert.deepEqual(guarded(after, sim, 'j4'), { rejected: 'stuck' }, '再起動後は動いたままのランナーと重ならない');
  assert.equal(sim.maxActive, 1);
  sim.release(); await b.done;
});
