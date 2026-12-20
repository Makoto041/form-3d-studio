import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, readdirSync, readFileSync as rf, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import { createLocalRunner, createLocalRunnerForTest } from '../server/gen/local-run.js';

const FIXTURE = fileURLToPath(new URL('./local-run.fixture.js', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'localrun-'));
const runners = [];
const pids = new Set();
let seq = 0;

function make(mode, over = {}, hooks) {
  const out = path.join(root, `o${++seq}`);
  const { extra, ...rest } = over;
  const config = { command: process.execPath, args: [FIXTURE, mode, out, ...(extra ? [String(extra)] : [])], workRoot: path.join(root, 'work'), timeoutMs: 5000, stopConfirmMs: 2000, ...rest };
  const r = hooks ? createLocalRunnerForTest(config, hooks) : createLocalRunner(config);
  runners.push(r);
  return { r, out };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFile(f) { for (let i = 0; i < 300 && !existsSync(f); i++) await sleep(20); return readFileSync(f, 'utf8'); }
async function rejection(p) { try { await p; } catch (e) { return e; } assert.fail('拒否されるはず'); }

after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* 試験用の一時ディレクトリ */ } });

afterEach(async () => {
  for (const r of runners.splice(0)) await r.close();
  for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch {} try { process.kill(pid, 'SIGKILL'); } catch {} }
  pids.clear();
});

test('成功: result 解決、exited・stopped:true、onStarted は 1 回', async () => {
  const { r } = make('ok');
  const started = [];
  const h = r.run({ jobId: 'job-1' }, { onStarted: (x) => started.push(x) });
  const res = await h.result;
  assert.deepEqual(res, { exit: { code: 0, signal: null } });
  const d = await h.disposition;
  assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true);
  assert.equal(started.length, 1); assert.equal(started[0].pid, d.pid);
  assert.ok(Object.isFrozen(d));
  assert.ok(statSync(path.join(root, 'work', 'job-1')).isDirectory());
});

test('onStarted の例外は監督を壊さない', async () => {
  const { r } = make('ok');
  const h = r.run({ jobId: 'j' }, { onStarted: () => { throw new Error('x'); } });
  await h.result;
  assert.equal((await h.disposition).kind, 'exited');
});

test('env は空で渡る', async () => {
  const { r, out } = make('ok');
  const h = r.run({ jobId: 'e1' });
  await h.result;
  assert.equal(readFileSync(out + '.env', 'utf8'), '0');
});

test('許可した env だけが渡る', async () => {
  const { r, out } = make('ok', { env: { FOO: 'bar' } });
  await r.run({ jobId: 'e2' }).result;
  assert.equal(readFileSync(out + '.env', 'utf8'), '1');
});

test('0 以外の終了は gen_failed', async () => {
  const { r } = make('fail');
  const h = r.run({ jobId: 'f1' });
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_failed'); assert.equal(e.status, 502);
  const d = await h.disposition;
  assert.equal(d.kind, 'exited'); assert.deepEqual(d.exit, { code: 3, signal: null });
});

test('時間切れ: gen_timeout、pid が消える', async () => {
  const { r, out } = make('hang', { timeoutMs: 300 });
  const h = r.run({ jobId: 't1' });
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_timeout'); assert.equal(e.status, 504);
  const d = await h.disposition;
  assert.equal(d.stopped, true); assert.equal(d.kind, 'exited'); assert.equal(d.reason, 'timeout');
  const tpid = Number(readFileSync(out + '.pid', 'utf8'));
  pids.add(tpid);
  assert.equal(alive(tpid), false);
});

test('取り消し: gen_cancelled、孫も消える', async () => {
  const { r, out } = make('grandchild-hang', { stopConfirmMs: 10000 });
  const ac = new AbortController();
  const h = r.run({ jobId: 'c1' }, { signal: ac.signal });
  const gpid = Number(await waitFile(out + '.gpid'));
  pids.add(gpid);
  const pid = Number(await waitFile(out + '.pid'));
  ac.abort();
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_cancelled'); assert.equal(e.status, 409);
  const d = await h.disposition;
  assert.equal(d.stopped, true);
  assert.equal(alive(pid), false); assert.equal(alive(gpid), false);
});

test('孫を残して自分は終わる: グループは止まり stopped:true だが、結果は拒否（出力が不完全かもしれない）', async () => {
  const { r, out } = make('grandchild-leave', { stopConfirmMs: 10000 });
  const h = r.run({ jobId: 'g1' });
  assert.equal((await rejection(h.result)).code, 'gen_failed'); // 自分は 0 終了でも拒否
  const d = await h.disposition;
  assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true); assert.equal(d.reason, 'residue');
  assert.deepEqual(d.exit, { code: 0, signal: null });
  const gpid = Number(readFileSync(out + '.gpid', 'utf8'));
  pids.add(gpid);
  assert.equal(alive(gpid), false);
});

test('止まらない signalGroup: unconfirmed・stopped:false、disposition は 1 回だけ解決', async () => {
  const { r, out } = make('hang', { timeoutMs: 200, stopConfirmMs: 300 }, { signalGroup: () => {} });
  const h = r.run({ jobId: 'u1' });
  const pid = Number(await waitFile(out + '.pid'));
  pids.add(pid);
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_timeout');
  const d = await h.disposition;
  assert.equal(d.kind, 'unconfirmed'); assert.equal(d.stopped, false);
  assert.ok(Object.isFrozen(d));
  assert.equal(await h.disposition, d); // 同じ値のまま
});

// 子とグループの実際の停止を許すかを切り替えられる signalGroup（止まらない状態の再現）
function gate() {
  const g = { real: false, calls: 0 };
  g.fn = (pgid, sig) => { g.calls++; if (g.real) process.kill(-pgid, sig); };
  return g;
}
async function startedWithin(r, prefix, ms) {
  for (let i = 0, t = Date.now(); Date.now() - t < ms; i++) {
    let pid = null;
    const h = r.run({ jobId: `${prefix}${i}` }, { onStarted: (x) => { pid = x.pid; } });
    h.result.catch(() => {});
    const d = await h.disposition.catch(() => null);
    if (pid !== null) return pid;
    assert.equal(d?.kind, 'not_started');
    await sleep(100);
  }
  return null;
}

test('P2-1: unconfirmed のあとは次を起動せず gen_unconfirmed。確認できると次が通る', async () => {
  const g = gate();
  const { r, out } = make('hang', { timeoutMs: 200, stopConfirmMs: 300 }, { signalGroup: g.fn });
  const h1 = r.run({ jobId: 'p1' });
  const pid = Number(await waitFile(out + '.pid'));
  pids.add(pid);
  await rejection(h1.result);
  assert.equal((await h1.disposition).kind, 'unconfirmed');
  let started = 0;
  const h2 = r.run({ jobId: 'p2' }, { onStarted: () => { started++; } });
  const e = await rejection(h2.result);
  assert.equal(e.code, 'gen_unconfirmed'); assert.equal(e.status, 503);
  assert.equal((await h2.disposition).kind, 'not_started');
  assert.equal(started, 0);
  assert.equal(existsSync(path.join(root, 'work', 'p2')), false);
  assert.equal(alive(pid), true); // 前の子はまだ残っている
  g.real = true; // 止められるようになる。裏の確認が子を止め、枠が空く
  const next = await startedWithin(r, 'p3-', 5000);
  assert.ok(next !== null, '確認できたあとは次が起動する');
  pids.add(next);
  assert.equal(alive(pid), false);
});

test('P2-1: close は裏の確認を止めて、永久に待たずに戻る', async () => {
  const g = gate();
  const { r, out } = make('hang', { timeoutMs: 100, stopConfirmMs: 200 }, { signalGroup: g.fn });
  const h = r.run({ jobId: 'cl1' });
  pids.add(Number(await waitFile(out + '.pid')));
  await rejection(h.result);
  assert.equal((await h.disposition).kind, 'unconfirmed');
  const t = Date.now();
  await r.close();
  assert.ok(Date.now() - t < 1000);
  const n = g.calls;
  await sleep(600);
  assert.equal(g.calls, n, 'close のあとは確認の呼び出しが止まっている');
});

test('P2-1: EPERM を投げる signalGroup は unconfirmed（成功も拒否）', async () => {
  const eperm = () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); };
  const ok = make('ok', { stopConfirmMs: 200 }, { signalGroup: eperm });
  const h = ok.r.run({ jobId: 'ep1' });
  assert.equal((await rejection(h.result)).code, 'gen_failed');
  const d = await h.disposition;
  assert.equal(d.kind, 'unconfirmed'); assert.equal(d.stopped, false);
  const e2 = (await rejection(ok.r.run({ jobId: 'ep2' }).result)).code;
  assert.equal(e2, 'gen_unconfirmed');
});

test('P2-2: 確認できない成功（code 0・グループの残りを確かめられない）は拒否', async () => {
  const { r } = make('ok', { stopConfirmMs: 200 }, { signalGroup: () => {} });
  const h = r.run({ jobId: 'nc1' });
  assert.equal((await rejection(h.result)).code, 'gen_failed');
  const d = await h.disposition;
  assert.equal(d.kind, 'unconfirmed'); assert.equal(d.stopped, false); assert.equal(d.reason, 'residue');
});

test('想定外の内部失敗: 起動済みなら止めて unconfirmed、確認できたら枠が空く', async () => {
  const { r, out } = make('hang', { timeoutMs: 200 }, { now: () => { throw new Error('boom'); } });
  const h = r.run({ jobId: 'in1' });
  const pid = Number(await waitFile(out + '.pid'));
  pids.add(pid);
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_failed');
  const d = await h.disposition;
  assert.equal(d.kind, 'unconfirmed'); assert.equal(d.reason, 'internal'); assert.equal(d.pid, pid);
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(20);
  assert.equal(alive(pid), false); // killGroup 済み
  const next = await startedWithin(r, 'in2-', 5000); // 裏の確認で枠が空き、次が起動する
  assert.ok(next !== null);
  pids.add(next);
});

test('spawn が同期で投げる: not_started・gen_failed。枠は塞がらない', async () => {
  const { r } = make('ok', {}, { spawn: () => { throw new Error('x'); } });
  for (const id of ['sp1', 'sp2']) {
    const h = r.run({ jobId: id });
    assert.equal((await rejection(h.result)).code, 'gen_failed');
    const d = await h.disposition;
    assert.equal(d.kind, 'not_started'); assert.equal(d.reason, 'spawn_failed');
  }
});

test('mkdir の途中の abort: 起動しない', async () => {
  let spawned = 0;
  const { r } = make('ok', {}, { spawn: (...a) => { spawned++; return nodeSpawn(...a); } });
  const ac = new AbortController();
  const h = r.run({ jobId: 'ab1' }, { signal: ac.signal });
  ac.abort(); // run の同期の部分が終わった直後（作業ディレクトリの作成の前後）
  assert.equal((await rejection(h.result)).code, 'gen_cancelled');
  assert.equal((await h.disposition).kind, 'not_started');
  assert.equal(spawned, 0);
});

test('既存のディレクトリ・リンクの jobId は起動しない', async () => {
  const work = path.join(root, 'work');
  mkdirSync(path.join(work, 'dir1'), { recursive: true });
  const outside = path.join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, path.join(work, 'link1'));
  const { r } = make('ok');
  for (const id of ['dir1', 'link1']) {
    let started = 0;
    const h = r.run({ jobId: id }, { onStarted: () => { started++; } });
    assert.equal((await rejection(h.result)).code, 'gen_failed');
    const d = await h.disposition;
    assert.equal(d.kind, 'not_started'); assert.equal(d.reason, 'workdir_failed');
    assert.equal(started, 0);
  }
  assert.deepEqual(readdirSync(outside), []);
});

test('不正な signal・opts は同期で投げず、枠も塞がない', async () => {
  const { r } = make('ok');
  for (const sig of [{ aborted: false }, 5, null, 'x', { aborted: false, addEventListener() {} }]) {
    let h;
    assert.doesNotThrow(() => { h = r.run({ jobId: 'sg1' }, { signal: sig }); });
    assert.equal((await rejection(h.result)).code, 'gen_failed');
    assert.equal((await h.disposition).kind, 'not_started');
  }
  for (const o of [null, 5, 'x']) {
    assert.doesNotThrow(() => r.run({ jobId: 'sg2' }, o));
    await sleep(0);
  }
  for (const inp of [null, 5, undefined, { get jobId() { throw new Error('x'); } }]) {
    let h;
    assert.doesNotThrow(() => { h = r.run(inp); });
    await rejection(h.result);
  }
  await r.close();
  await r.run({ jobId: 'sg3' }).result.catch(() => {});
});

test('限界を固定: 新しいセッションへ抜けた子孫がいても stopped:true になる（既知の限界）', async () => {
  const { r, out } = make('grandchild-escape', { stopConfirmMs: 10000 });
  const h = r.run({ jobId: 'es1' });
  await h.result.catch(() => {});
  const d = await h.disposition;
  const gpid = Number(await waitFile(out + '.gpid'));
  pids.add(gpid); // 必ず止める
  assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true);
  assert.equal(alive(gpid), true); // 検知も停止もできていない
});

test('起動失敗: gen_failed、not_started、文言にパスが出ない', async () => {
  const cmd = '/nonexistent/secret-runner';
  const { r } = make('ok', { command: cmd });
  const h = r.run({ jobId: 's1' });
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_failed');
  const d = await h.disposition;
  assert.equal(d.kind, 'not_started'); assert.equal(d.pid, null);
  assert.ok(!e.message.includes(cmd) && !e.message.includes(root) && !e.message.includes('ENOENT'));
});

test('2 件目は busy で起動しない', async () => {
  const { r, out } = make('hang');
  const h1 = r.run({ jobId: 'b1' });
  await waitFile(out + '.pid');
  let started = 0;
  const h2 = r.run({ jobId: 'b2' }, { onStarted: () => { started++; } });
  const e = await rejection(h2.result);
  assert.equal(e.code, 'gen_busy');
  assert.equal((await h2.disposition).kind, 'not_started');
  assert.equal(started, 0);
  assert.equal(existsSync(path.join(root, 'work', 'b2')), false);
  await r.close();
  assert.equal((await h1.disposition).stopped, true);
  assert.equal((await rejection(h1.result)).code, 'gen_closed');
});

test('終わったあとは次の run ができる', async () => {
  const { r } = make('ok');
  await r.run({ jobId: 'n1' }).result;
  await r.run({ jobId: 'n2' }).result;
});

test('起動前に中断済みなら not_started', async () => {
  const { r } = make('ok');
  const ac = new AbortController(); ac.abort();
  const h = r.run({ jobId: 'a1' }, { signal: ac.signal });
  assert.equal((await rejection(h.result)).code, 'gen_cancelled');
  assert.equal((await h.disposition).kind, 'not_started');
  assert.equal(existsSync(path.join(root, 'work', 'a1')), false);
});

test('jobId の検証', async () => {
  const { r } = make('ok');
  for (const bad of ['../x', '.', '..', 'a/b', '', 'a b', 'x'.repeat(65), 5, undefined]) {
    const h = r.run({ jobId: bad });
    assert.equal((await rejection(h.result)).code, 'gen_failed');
    assert.equal((await h.disposition).kind, 'not_started');
  }
});

test('close のあとの run は not_started・gen_closed（503）', async () => {
  const { r } = make('ok');
  await r.close();
  const h = r.run({ jobId: 'z1' });
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_closed'); assert.equal(e.status, 503);
  assert.equal((await h.disposition).kind, 'not_started');
});

test('設定の誤りは作成時に固定の文言で投げる', () => {
  const ok = { command: process.execPath, args: [], workRoot: root, timeoutMs: 100, stopConfirmMs: 100 };
  assert.doesNotThrow(() => createLocalRunner(ok));
  for (const bad of [{ command: 'node' }, { args: 'x' }, { workRoot: 'rel' }, { env: { 'A-B': 'x' } }, { env: { A: 1 } }, { timeoutMs: 0 }, { stopConfirmMs: 1.5 }]) {
    assert.throws(() => createLocalRunner({ ...ok, ...bad }), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
  }
});

test('result を誰も待たなくても未処理の拒否にならない', async () => {
  const seen = [];
  const f = (e) => seen.push(e);
  process.on('unhandledRejection', f);
  try {
    const { r } = make('fail');
    const h = r.run({ jobId: 'w1' });
    await h.disposition;
    await sleep(50);
  } finally { process.off('unhandledRejection', f); }
  assert.equal(seen.length, 0);
});

// ---- 3b: 入力・出力・メモリ・削除・残骸 ----
const U8 = (s) => new Uint8Array(Buffer.from(s));
const job = (id) => path.join(root, 'work', id);
const OUT = { outputName: 'model.glb' };
async function waitGone(f, ms = 5000) { for (let t = Date.now(); Date.now() - t < ms && existsSync(f); ) await sleep(20); return !existsSync(f); }

test('3b 入力: files が in/ に 0600 で書かれ、擬似ランナーが読める。引数・env には入らない', async () => {
  const { r, out } = make('echo', OUT);
  const h = r.run({ jobId: 'in-ok', files: [{ name: 'a.txt', data: U8('AB') }, { name: 'b_2-x', data: U8('CD') }] });
  const res = await h.result;
  assert.equal(Buffer.from(res.bytes).toString(), 'ABCD');
  assert.deepEqual(res.exit, { code: 0, signal: null });
  assert.equal(readFileSync(out + '.modes', 'utf8'), 'a.txt:600,b_2-x:600');
  assert.equal(readFileSync(out + '.env', 'utf8'), '0');
  assert.equal(statSync(path.join(job('in-ok'), 'in')).mode & 0o777, 0o700);
});

test('3b 入力: 不正な name・重複・上限超過・型違いは起動しない（not_started・gen_failed、ディレクトリも作らない）', async () => {
  const { r } = make('echo', { ...OUT, maxInputBytes: 4 });
  const d = (n, x = 'a') => ({ name: n, data: U8(x) });
  const cases = [
    [d('../x')], [d('.hidden')], [d('a/b')], [d('')], [d('a b')], [d('x'.repeat(65))], [d('a\0b')],
    [d('a'), d('a')], [d('A'), d('a')], [d('a', 'abc'), d('b', 'de')],
    [{ name: 'a', data: 'str' }], [{ name: 'a', data: [1] }], [{ name: 5, data: U8('a') }], [{ name: 'a' }],
    [{ name: 'a', data: U8('a'), extra: 1 }], [null], 'x', {}, [d('a')].concat(Array.from({ length: 64 }, (_, i) => d('f' + i, ''))),
  ];
  let i = 0;
  for (const files of cases) {
    let started = 0;
    const id = `in-bad${i++}`;
    const h = r.run({ jobId: id, files }, { onStarted: () => { started++; } });
    assert.equal((await rejection(h.result)).code, 'gen_failed', `case ${i}`);
    const disp = await h.disposition;
    assert.equal(disp.kind, 'not_started'); assert.equal(disp.reason, 'invalid_input');
    assert.equal(started, 0);
    assert.equal(existsSync(job(id)), false);
  }
  // 上限ちょうどは通る
  assert.ok((await r.run({ jobId: 'in-edge', files: [d('a', 'abcd')] }).result).bytes.length === 4);
});

test('3b 出力: outputName が無ければ読まない（result は { exit } のまま）', async () => {
  const { r } = make('ok');
  assert.deepEqual(await r.run({ jobId: 'o-none' }).result, { exit: { code: 0, signal: null } });
});

test('3b 出力: 無い・空・上限超過・リンク・ディレクトリ・ハードリンクは拒否（disposition は exited）', async () => {
  const cases = [['ok', {}], ['out-empty', {}], ['out-big', { maxOutputBytes: 100 }], ['out-link', {}], ['out-dir', {}], ['out-hard', {}]];
  for (const [mode, over] of cases) {
    const { r, out } = make(mode, { ...OUT, ...over });
    const h = r.run({ jobId: `o-${mode}` });
    const e = await rejection(h.result);
    assert.equal(e.code, 'gen_invalid_output', mode); assert.equal(e.status, 502);
    assert.ok(!e.message.includes(root));
    const d = await h.disposition;
    assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true);
    if (mode === 'out-link') assert.equal(readFileSync(out + '.secret', 'utf8'), 'secret');
  }
  // 上限ちょうどは通る
  const { r } = make('out-big', { ...OUT, maxOutputBytes: 150 });
  assert.equal((await r.run({ jobId: 'o-edge' }).result).bytes.length, 150);
});

test('3b 出力: out/ 自体がリンクなら拒否', async () => {
  const outside = path.join(root, 'outdir-target');
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'model.glb'), 'abc');
  const { r } = make('ok', OUT, {
    spawn: (cmd, args, o) => { // 起動の直前に out/ をリンクへ差し替える代役
      rmSyncQuiet(path.join(o.cwd, 'out')); symlinkSync(outside, path.join(o.cwd, 'out'));
      return nodeSpawn(cmd, args, o);
    },
  });
  assert.equal((await rejection(r.run({ jobId: 'o-outlink' }).result)).code, 'gen_invalid_output');
});
function rmSyncQuiet(p) { try { rmSync(p, { recursive: true }); } catch {} }

test('3b 出力: 確認できない・residue・時間切れ・失敗では、出力があっても読まない', async () => {
  const a = make('ok', OUT, { signalGroup: () => {} }); // 確認できない
  const ha = a.r.run({ jobId: 'n-unc' });
  assert.equal((await rejection(ha.result)).code, 'gen_failed');
  assert.equal((await ha.disposition).kind, 'unconfirmed');
  const b = make('out-leave', { ...OUT, stopConfirmMs: 10000 });
  const hb = b.r.run({ jobId: 'n-res' });
  assert.equal((await rejection(hb.result)).code, 'gen_failed');
  assert.equal((await hb.disposition).reason, 'residue');
  pids.add(Number(readFileSync(b.out + '.gpid', 'utf8')));
  const c = make('out-hang', { ...OUT, timeoutMs: 300 });
  const hc = c.r.run({ jobId: 'n-to' });
  assert.equal((await rejection(hc.result)).code, 'gen_timeout');
  assert.equal((await hc.disposition).stopped, true);
  const d = make('fail', OUT);
  assert.equal((await rejection(d.r.run({ jobId: 'n-fail' }).result)).code, 'gen_failed');
});

test('3b メモリ: 上限を超えると止めて gen_out_of_memory、stopped:true、子は残らない', async () => {
  const { r, out } = make('mem', { extra: 150, maxRssMb: 64, rssPollMs: 50, timeoutMs: 20000, stopConfirmMs: 5000 });
  assert.equal(r.capabilities.rssMonitor, true);
  const h = r.run({ jobId: 'm1' });
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_out_of_memory'); assert.equal(e.status, 502);
  const d = await h.disposition;
  assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true); assert.equal(d.reason, 'oom');
  const pid = Number(await waitFile(out + '.pid'));
  pids.add(pid);
  assert.equal(alive(pid), false);
});

test('3b メモリ: 孫の分も合計に入る（子は小さく、孫が大きい）', async () => {
  const { r, out } = make('mem-grandchild', { extra: 150, maxRssMb: 64, rssPollMs: 50, timeoutMs: 20000, stopConfirmMs: 10000 });
  const h = r.run({ jobId: 'm2' });
  assert.equal((await rejection(h.result)).code, 'gen_out_of_memory');
  const d = await h.disposition;
  assert.equal(d.stopped, true);
  const gpid = Number(readFileSync(out + '.gpid', 'utf8'));
  pids.add(gpid);
  assert.equal(alive(gpid), false);
});

test('3b メモリ: 上限内なら止めない。maxRssMb 未指定なら監視なし', async () => {
  const a = make('ok', { maxRssMb: 4096, rssPollMs: 20 });
  assert.equal(a.r.capabilities.rssMonitor, true);
  await a.r.run({ jobId: 'm3' }).result;
  const b = make('ok');
  assert.equal(b.r.capabilities.rssMonitor, false);
  assert.ok(Object.isFrozen(b.r.capabilities));
});

test('3b メモリ: /proc を読めない環境では監視なしで動き、capabilities に出る', async () => {
  let reads = 0;
  const { r } = make('mem', { extra: 100, maxRssMb: 64, rssPollMs: 20, timeoutMs: 600, stopConfirmMs: 5000 }, { procAvailable: () => false, readGroupRss: () => { reads++; return null; } });
  assert.equal(r.capabilities.rssMonitor, false);
  const h = r.run({ jobId: 'm4' });
  assert.equal((await rejection(h.result)).code, 'gen_timeout'); // メモリでは止まらず、時間切れで止まる
  assert.equal(reads, 0);
  // 測定できない回（null）は無視する
  const g = make('hang', { maxRssMb: 64, rssPollMs: 20, timeoutMs: 400 }, { procAvailable: () => true, readGroupRss: () => null });
  assert.equal((await rejection(g.r.run({ jobId: 'm5' }).result)).code, 'gen_timeout');
});

test('3b 削除: removeWorkDir は既定で無効（既存の挙動）', async () => {
  const { r } = make('ok');
  await r.run({ jobId: 'd0' }).result;
  assert.equal(existsSync(job('d0')), true);
});

test('3b 削除: 成功・失敗・時間切れ（確認済み）で消える。出力を読んだあとに消す', async () => {
  const a = make('echo', { ...OUT, removeWorkDir: true });
  const res = await a.r.run({ jobId: 'd1', files: [{ name: 'a', data: U8('xyz') }] }).result;
  assert.equal(Buffer.from(res.bytes).toString(), 'xyz');
  assert.equal(existsSync(job('d1')), false);
  const b = make('fail', { removeWorkDir: true });
  await rejection(b.r.run({ jobId: 'd2' }).result);
  assert.equal(existsSync(job('d2')), false);
  const c = make('hang', { removeWorkDir: true, timeoutMs: 200 });
  const hc = c.r.run({ jobId: 'd3' });
  await rejection(hc.result);
  assert.equal((await hc.disposition).stopped, true);
  assert.equal(existsSync(job('d3')), false);
  const e = make('ok', { removeWorkDir: true }, { spawn: () => { throw new Error('x'); } });
  await rejection(e.r.run({ jobId: 'd4' }).result);
  assert.equal(existsSync(job('d4')), false);
  assert.equal(a.r.stats().cleanupFailures, 0);
});

test('3b 削除: 既存のディレクトリ（自分が作っていない）は消さない。リンクは辿らない', async () => {
  const work = path.join(root, 'work');
  mkdirSync(path.join(work, 'keep'), { recursive: true });
  writeFileSync(path.join(work, 'keep', 'f'), 'x');
  const { r } = make('ok', { removeWorkDir: true });
  await rejection(r.run({ jobId: 'keep' }).result);
  assert.equal(readFileSync(path.join(work, 'keep', 'f'), 'utf8'), 'x');
  // 作業ディレクトリの中のリンクは、先を消さずリンクだけ消える
  const target = path.join(root, 'link-target');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'precious'), 'p');
  const l = make('ok', { removeWorkDir: true }, {
    spawn: (cmd, args, o) => { symlinkSync(target, path.join(o.cwd, 'lnk')); return nodeSpawn(cmd, args, o); },
  });
  await l.r.run({ jobId: 'd5' }).result;
  assert.equal(existsSync(job('d5')), false);
  assert.equal(readFileSync(path.join(target, 'precious'), 'utf8'), 'p');
});

test('3b 削除: unconfirmed の間は残り、裏の確認のあと消える', async () => {
  const g = gate();
  const { r, out } = make('hang', { removeWorkDir: true, timeoutMs: 200, stopConfirmMs: 300 }, { signalGroup: g.fn });
  const h = r.run({ jobId: 'd6' });
  pids.add(Number(await waitFile(out + '.pid')));
  await rejection(h.result);
  assert.equal((await h.disposition).kind, 'unconfirmed');
  assert.equal(existsSync(job('d6')), true);
  await sleep(400);
  assert.equal(existsSync(job('d6')), true);
  g.real = true;
  assert.equal(await waitGone(job('d6')), true);
});

test('3b 削除: 失敗は計数に残り、result・disposition は変わらない', async () => {
  const { r } = make('ok', { removeWorkDir: true }, {
    spawn: (cmd, args, o) => { // 作業ディレクトリをファイルに差し替えて、消す前の確認で失敗させる
      const c = nodeSpawn(cmd, args, o);
      c.on('exit', () => { rmSyncQuiet(o.cwd); writeFileSync(o.cwd, 'x'); });
      return c;
    },
  });
  assert.equal(r.stats().cleanupFailures, 0);
  const h = r.run({ jobId: 'd7' });
  assert.deepEqual(await h.result, { exit: { code: 0, signal: null } });
  assert.equal((await h.disposition).kind, 'exited');
  assert.equal(r.stats().cleanupFailures, 1);
  assert.ok(Object.isFrozen(r.stats()));
});

test('3b 残骸: listLeftovers は名前を返すだけで、作成時にも何も消さない', async () => {
  const work = path.join(root, 'left');
  mkdirSync(path.join(work, 'old-1'), { recursive: true });
  writeFileSync(path.join(work, 'old-1', 'f'), 'x');
  mkdirSync(path.join(work, 'old-0'));
  const { r } = make('ok', { workRoot: work, removeWorkDir: true });
  assert.deepEqual(await r.listLeftovers(), ['old-0', 'old-1']);
  await r.run({ jobId: 'new-1' }).result;
  assert.deepEqual(await r.listLeftovers(), ['old-0', 'old-1']); // 自分のものは消え、残骸はそのまま
  assert.equal(existsSync(path.join(work, 'old-1', 'f')), true);
  const none = make('ok', { workRoot: path.join(root, 'nonexistent') });
  assert.deepEqual(await none.r.listLeftovers(), []);
});

test('3b 設定: 新しい項目の誤りは固定の文言で投げる', () => {
  const ok = { command: process.execPath, args: [], workRoot: root, timeoutMs: 100, stopConfirmMs: 100 };
  assert.doesNotThrow(() => createLocalRunner({ ...ok, outputName: 'model.glb', maxRssMb: 64, rssPollMs: 10, maxInputBytes: 1, maxOutputBytes: 1, removeWorkDir: true }));
  for (const bad of [{ outputName: '../x' }, { outputName: '.x' }, { outputName: 5 }, { maxRssMb: 63 }, { maxRssMb: 1.5 }, { rssPollMs: 9 }, { maxInputBytes: 0 }, { maxOutputBytes: 2 ** 40 }, { removeWorkDir: 'yes' }]) {
    assert.throws(() => createLocalRunner({ ...ok, ...bad }), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
  }
});

test('製品のコードから local-run.js が import されていない', () => {
  const base = path.join(path.dirname(FIXTURE), '..');
  const hits = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === 'vendor' || ent.name === '.git') continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(js|mjs|html)$/.test(ent.name) && p !== path.join(base, 'server/gen/local-run.js') && rf(p, 'utf8').includes('local-run')) hits.push(path.relative(base, p));
    }
  };
  for (const d of ['server', 'shared', 'web']) walk(path.join(base, d));
  assert.deepEqual(hits, []);
});
