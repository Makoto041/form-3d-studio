import { open as fsOpenFile } from 'node:fs/promises';
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { constants as fsc, mkdtempSync, mkdirSync, symlinkSync, linkSync, writeFileSync, renameSync, readlinkSync, readFileSync, existsSync, readdirSync, readFileSync as rf, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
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

test('確認の後に届いた中断（外れなかった listener）は、空だと確かめたグループへ信号を送らない', async () => {
  // removeEventListener が効かない signal。監督が外したつもりでも listener が残り、終了後に呼べる。
  let listener = null;
  const sticky = { aborted: false, addEventListener: (_t, fn) => { listener = fn; }, removeEventListener: () => {} };
  const sent = [];
  const { r } = make('ok', {}, { signalGroup: (pid, sig) => { sent.push(sig); process.kill(-pid, sig); } });
  const h = r.run({ jobId: 'late-abort' }, { signal: sticky });
  await h.result;
  assert.equal((await h.disposition).stopped, true);
  assert.equal(typeof listener, 'function');
  sent.length = 0;
  listener();
  assert.deepEqual(sent, []);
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
    [d('../x')], [d('.hidden')], [d('-rf')], [d('-')], [d('a/b')], [d('')], [d('a b')], [d('x'.repeat(65))], [d('a\0b')],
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

test('3b メモリ: 上限内なら止めない（小さく確保したまま終わらない子は gen_timeout で終わる）。maxRssMb 未指定なら監視なし', async () => {
  const a = make('mem', { extra: 10, maxRssMb: 4096, rssPollMs: 20, timeoutMs: 800, stopConfirmMs: 5000 });
  assert.equal(a.r.capabilities.rssMonitor, true);
  const h = a.r.run({ jobId: 'm3' });
  assert.equal((await rejection(h.result)).code, 'gen_timeout'); // gen_out_of_memory ではない
  const d = await h.disposition;
  assert.equal(d.reason, 'timeout'); assert.equal(d.stopped, true);
  pids.add(Number(await waitFile(a.out + '.pid')));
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

test('3b 残す: 作業ディレクトリは成功・失敗・時間切れ・起動の失敗・unconfirmed のどれでも残り、listLeftovers で見える', async () => {
  const work = path.join(root, 'keep-all');
  const a = make('echo', { ...OUT, workRoot: work });
  assert.equal(Buffer.from((await a.r.run({ jobId: 'k1', files: [{ name: 'a', data: U8('xyz') }] }).result).bytes).toString(), 'xyz');
  assert.equal(readFileSync(path.join(work, 'k1', 'in', 'a'), 'utf8'), 'xyz');
  const b = make('fail', { workRoot: work });
  await rejection(b.r.run({ jobId: 'k2' }).result);
  const c = make('hang', { workRoot: work, timeoutMs: 200 });
  const hc = c.r.run({ jobId: 'k3' });
  await rejection(hc.result);
  assert.equal((await hc.disposition).stopped, true);
  const e = make('ok', { workRoot: work }, { spawn: () => { throw new Error('x'); } });
  await rejection(e.r.run({ jobId: 'k4' }).result);
  const g = gate();
  const u = make('hang', { workRoot: work, timeoutMs: 200, stopConfirmMs: 300 }, { signalGroup: g.fn });
  const hu = u.r.run({ jobId: 'k5' });
  pids.add(Number(await waitFile(u.out + '.pid')));
  await rejection(hu.result);
  assert.equal((await hu.disposition).kind, 'unconfirmed');
  g.real = true;
  await u.r.close();
  for (const id of ['k1', 'k2', 'k3', 'k4', 'k5']) assert.ok(statSync(path.join(work, id)).isDirectory(), id);
  assert.deepEqual((await a.r.listLeftovers()).names, ['k1', 'k2', 'k3', 'k4', 'k5']);
  assert.equal('stats' in a.r, false); // 削除の失敗の計数（stats）も削除とともに外した
});

test('3b 設定: removeWorkDir は true でも false でも構成エラー（黙って無視しない）', () => {
  const ok = { command: process.execPath, args: [], workRoot: root, timeoutMs: 100, stopConfirmMs: 100 };
  for (const v of [true, false, undefined, 'yes']) {
    assert.throws(() => createLocalRunner({ ...ok, removeWorkDir: v }), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
    assert.throws(() => createLocalRunnerForTest({ ...ok, removeWorkDir: v }, {}), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
  }
  assert.throws(() => createLocalRunner(Object.assign(Object.create({ removeWorkDir: false }), ok)), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
  assert.doesNotThrow(() => createLocalRunner(ok));
});

test('3b 残骸: listLeftovers は名前を返すだけで、作成時にも何も消さない', async () => {
  const work = path.join(root, 'left');
  mkdirSync(path.join(work, 'old-1'), { recursive: true });
  writeFileSync(path.join(work, 'old-1', 'f'), 'x');
  mkdirSync(path.join(work, 'old-0'));
  const { r } = make('ok', { workRoot: work });
  assert.deepEqual(await r.listLeftovers(), { names: ['old-0', 'old-1'], skipped: 0, truncated: false });
  await r.run({ jobId: 'new-1' }).result;
  assert.deepEqual(await r.listLeftovers(), { names: ['new-1', 'old-0', 'old-1'], skipped: 0, truncated: false }); // 自分のものも残骸もそのまま
  assert.equal(existsSync(path.join(work, 'old-1', 'f')), true);
  const none = make('ok', { workRoot: path.join(root, 'nonexistent') });
  assert.deepEqual(await none.r.listLeftovers(), { names: [], skipped: 0, truncated: false });
});

test('P3-4: listLeftovers は jobId の形の名前だけを最大 1000 件返し、合わなかった数と打ち切りを返す', async () => {
  const work = path.join(root, 'left2');
  mkdirSync(work, { recursive: true });
  for (let i = 0; i < 1003; i++) writeFileSync(path.join(work, `j${String(i).padStart(4, '0')}`), '');
  for (const bad of ['has space', 'a.b', '日本語', 'x'.repeat(65)]) writeFileSync(path.join(work, bad), '');
  const { r } = make('ok', { workRoot: work });
  const l = await r.listLeftovers();
  assert.equal(l.names.length, 1000); assert.equal(l.names[0], 'j0000'); assert.equal(l.names[999], 'j0999');
  assert.equal(l.skipped, 4); assert.equal(l.truncated, true);
});

test('3b 設定: 新しい項目の誤りは固定の文言で投げる', () => {
  const ok = { command: process.execPath, args: [], workRoot: root, timeoutMs: 100, stopConfirmMs: 100 };
  assert.doesNotThrow(() => createLocalRunner({ ...ok, outputName: 'model.glb', maxRssMb: 64, rssPollMs: 10, maxInputBytes: 1, maxOutputBytes: 1 }));
  for (const bad of [{ outputName: '../x' }, { outputName: '.x' }, { outputName: 5 }, { maxRssMb: 63 }, { maxRssMb: 1.5 }, { rssPollMs: 9 }, { maxInputBytes: 0 }, { maxOutputBytes: 2 ** 40 }, { outputReadMs: 9 }, { outputReadMs: 1.5 }, { requireRssMonitor: 'yes' }]) {
    assert.throws(() => createLocalRunner({ ...ok, ...bad }), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
  }
});

test('P3-2: requireRssMonitor は、maxRssMb を設定したのに監視できないとき作成時に設定エラー（既定は監視なしで動く）', () => {
  const ok = { command: process.execPath, args: [], workRoot: root, timeoutMs: 100, stopConfirmMs: 100 };
  const noProc = { procAvailable: () => false };
  assert.doesNotThrow(() => createLocalRunnerForTest({ ...ok, maxRssMb: 64 }, noProc)); // 既定 false
  assert.throws(() => createLocalRunnerForTest({ ...ok, maxRssMb: 64, requireRssMonitor: true }, noProc), (e) => e.message === 'ローカル生成ランナーの設定が正しくありません。');
  assert.doesNotThrow(() => createLocalRunnerForTest({ ...ok, maxRssMb: 64, requireRssMonitor: true }, { procAvailable: () => true }));
  assert.doesNotThrow(() => createLocalRunnerForTest({ ...ok, requireRssMonitor: true }, noProc)); // maxRssMb が無ければ対象外
});

// ---- 独立レビューの修正: FIFO・ディレクトリの同一性・入力のすり替え ----
const mkfifo = (p) => execFileSync('mkfifo', [p]);

test('P1-1: 出力が FIFO でも期限内に gen_invalid_output。次の run が通る（lstat で弾く経路）', { timeout: 15000 }, async () => {
  const { r } = make('ok', { ...OUT, outputReadMs: 2000 }, {
    spawn: (cmd, args, o) => { mkfifo(path.join(o.cwd, 'out', 'model.glb')); return nodeSpawn(cmd, args, o); },
  });
  const h = r.run({ jobId: 'fifo-1' });
  assert.equal((await rejection(h.result)).code, 'gen_invalid_output');
  assert.equal((await h.disposition).kind, 'exited');
  const n = make('echo', OUT);
  assert.equal(Buffer.from((await n.r.run({ jobId: 'fifo-1b', files: [{ name: 'a', data: U8('z') }] }).result).bytes).toString(), 'z');
});

test('P1-1: lstat のあと open の直前に FIFO へ差し替えられても、O_NONBLOCK で止まらず gen_invalid_output（mkfifo を使う）', { timeout: 15000 }, async () => {
  const t0 = Date.now();
  let real = null;
  const { r } = make('echo', { ...OUT, outputReadMs: 5000 }, {
    openOutput: async (f, flags) => { // /proc/self/fd/<n>/ は mkfifo の子から見えないので、実パスに直す
      real = path.join(readlinkSync(path.dirname(f)), path.basename(f));
      rmSync(real); mkfifo(real); return (await import('node:fs/promises')).open(f, flags); },
  });
  const h = r.run({ jobId: 'fifo-2', files: [{ name: 'a', data: U8('x') }] });
  const e = await rejection(h.result);
  // 安全弁: O_NONBLOCK が外れて open が止まっていたら、書き手を一度開いて解放する（試験が終わらなくなるのでなく、下の検査で失敗して終わる）。
  // 正しい実装では読み手がいないので ENXIO になり何もしない。
  if (real) await fsOpenFile(real, fsc.O_WRONLY | fsc.O_NONBLOCK).then((w) => w.close(), () => {});
  assert.equal(e.code, 'gen_invalid_output');
  assert.equal((await h.disposition).kind, 'exited');
  assert.ok(Date.now() - t0 < 4000, '期限より前に拒否される（open で止まらない）');
  assert.ok(existsSync(path.join(job('fifo-2'), 'out', 'model.glb')));
});

test('P1-1: open が終わらなくても（差し替え）outputReadMs で gen_invalid_output。枠は残らず次の run が通る。タイマー・fd は片付く', { timeout: 15000 }, async () => {
  let release;
  const never = new Promise((_, rej) => { release = rej; });
  const { r } = make('echo', { ...OUT, outputReadMs: 150 }, { openOutput: () => never });
  const h = r.run({ jobId: 'stuck-1', files: [{ name: 'a', data: U8('x') }] });
  const t0 = Date.now();
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_invalid_output'); assert.equal(e.status, 502);
  assert.ok(Date.now() - t0 < 3000);
  const d = await h.disposition;
  assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true);
  release(new Error('end')); // 遅れて終わっても何も起きない
  const n = make('echo', OUT);
  assert.equal((await n.r.run({ jobId: 'stuck-2', files: [{ name: 'a', data: U8('y') }] }).result).bytes.length, 1);
  // 同じ runner でも次が通る（枠が残らない）
  let calls = 0;
  const again = make('echo', { ...OUT, outputReadMs: 150 }, { openOutput: (f, flags) => (++calls === 1 ? never : fsOpenFile(f, flags)) });
  const e3 = await rejection(again.r.run({ jobId: 'stuck-3', files: [{ name: 'a', data: U8('p') }] }).result);
  assert.equal(e3.code, 'gen_invalid_output');
  // 2 回目は gen_busy ではなく、起動して出力まで読める
  assert.equal((await again.r.run({ jobId: 'stuck-4', files: [{ name: 'a', data: U8('q') }] }).result).bytes.length, 1);
});

test('確認の後（出力の読み取り中）の close は、空だと確かめたグループへ信号を送らない', async () => {
  const sent = [];
  let runner;
  const hooks = {
    signalGroup: (pid, sig) => { sent.push(sig); process.kill(-pid, sig); },
    openOutput: async (f, flags) => { sent.length = 0; const closing = runner.close(); const fh = await fsOpenFile(f, flags); closing.catch(() => {}); return fh; },
  };
  runner = make('echo', OUT, hooks).r;
  const h = runner.run({ jobId: 'late-close', files: [{ name: 'a', data: U8('z') }] });
  assert.equal((await h.result).bytes.length, 1);
  assert.equal((await h.disposition).stopped, true);
  assert.equal(sent.filter((s) => s === 'SIGKILL').length, 0);
});

test('onStarted が拒否する Promise を返しても、未処理の拒否にならない', async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const { r } = make('ok');
    await r.run({ jobId: 'async-cb' }, { onStarted: async () => { throw new Error('x'); } }).result;
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(unhandled, 0);
  } finally { process.off('unhandledRejection', onUnhandled); }
});

test('P2-1: ジョブのディレクトリが外へのリンクに差し替えられても、外を読まない（gen_invalid_output）', async () => {
  const outside = path.join(root, 'swap-outside');
  const { r } = make('swap-read', { ...OUT, extra: outside });
  const h = r.run({ jobId: 'sw-1' });
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_invalid_output');
  assert.ok(!JSON.stringify(e).includes('OUTSIDE-SECRET'));
  assert.equal((await h.disposition).kind, 'exited');
  assert.equal(readFileSync(path.join(outside, 'out', 'model.glb'), 'utf8'), 'OUTSIDE-SECRET'); // 外は消えない
  assert.ok(existsSync(job('sw-1') + '-moved'));
});

test('P2-2: 別のディレクトリを自分の名前へ rename されても、消さない（削除の機能は無い）', async () => {
  const victim = path.join(root, 'work', 'old-1');
  mkdirSync(victim, { recursive: true });
  writeFileSync(path.join(victim, 'precious'), 'p');
  const { r } = make('swap-dir', { extra: victim });
  const h = r.run({ jobId: 'sw-2' });
  await h.result;
  assert.equal((await h.disposition).kind, 'exited');
  assert.equal(readFileSync(path.join(job('sw-2'), 'precious'), 'utf8'), 'p'); // 入れ替わったディレクトリは残る
  assert.ok(existsSync(job('sw-2') + '-moved'));
});

test('P2-1: out/ だけ別のディレクトリ（同じ名前）に差し替えられても読まない・消さない', async () => {
  const { r } = make('ok', { ...OUT }, {
    spawn: (cmd, args, o) => {
      const c = nodeSpawn(cmd, args, o);
      c.on('exit', () => { // 新しいものを先に作ってから入れ替える（古いものが残るので inode は再利用されない）
        mkdirSync(path.join(o.cwd, 'out2')); writeFileSync(path.join(o.cwd, 'out2', 'model.glb'), 'abc');
        renameSync(path.join(o.cwd, 'out'), path.join(o.cwd, 'out-old')); renameSync(path.join(o.cwd, 'out2'), path.join(o.cwd, 'out'));
      });
      return c;
    },
  });
  assert.equal((await rejection(r.run({ jobId: 'sw-3' }).result)).code, 'gen_invalid_output');
  assert.ok(existsSync(path.join(job('sw-3'), 'out-old')));
  assert.ok(existsSync(job('sw-3')));
});

test('P2-3: files の getter の name・data、Symbol.iterator を差し替えた配列、length を偽る配列もどきは起動しない', async () => {
  const { r } = make('echo', { ...OUT, maxInputBytes: 16 });
  let n = 0;
  const getName = { get name() { return ++n <= 3 ? 'ok.txt' : '../../escaped.txt'; }, data: U8('A') };
  let m = 0;
  const getData = { name: 'big', get data() { return ++m <= 2 ? new Uint8Array(1) : new Uint8Array(1024); } };
  const iter = [{ name: 'a', data: U8('A') }];
  iter[Symbol.iterator] = function* () { yield { name: '../evil', data: U8('E') }; };
  const fake = { length: 1, 0: { name: 'a', data: U8('A') } };
  const getterSlot = [];
  Object.defineProperty(getterSlot, '0', { get() { return { name: 'a', data: U8('A') }; }, enumerable: true });
  const symKey = { name: 'a', data: U8('A'), [Symbol('s')]: 1 };
  const proto = Object.create({ inherited: 1 }, { name: { value: 'a', enumerable: true }, data: { value: U8('A'), enumerable: true } });
  const proxied = new Proxy({ name: 'a', data: U8('A') }, {});
  const subclass = [{ name: 'a', data: new (class X extends Uint8Array { get byteLength() { return 0; } })(1024) }];
  const cases = [[getName], [getData], fake, getterSlot, [symKey], [proto], [proxied], subclass];
  let i = 0;
  for (const files of cases) {
    const id = `ts-${i++}`;
    const h = r.run({ jobId: id, files });
    const e = await rejection(h.result);
    assert.equal(e.code, 'gen_failed', `case ${i}`);
    assert.equal((await h.disposition).kind, 'not_started', `case ${i}`);
    assert.equal(existsSync(job(id)), false, `case ${i}`);
  }
  assert.equal(n, 0); assert.equal(m, 0); // getter は呼ばれない
  assert.equal(existsSync(path.join(root, 'work', 'escaped.txt')), false);
  // Symbol.iterator を差し替えた配列は、iterator を使わないので影響されない（添字で読んだ要素だけが書かれる）
  const hi = r.run({ jobId: 'ts-iter', files: iter });
  await hi.result;
  assert.deepEqual(readdirSync(path.join(job('ts-iter'), 'in')), ['a']);
  // 正しい入力は、ローカルにコピーした値で書かれる（呼び出し側が後から書き換えても影響しない）
  const src = U8('QQ');
  const h = r.run({ jobId: 'ts-ok', files: [{ name: 'a', data: src }] });
  src[0] = 0;
  assert.equal(Buffer.from((await h.result).bytes).toString(), 'QQ');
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

// ---- 書き込みの境界: 作業場所の準備は workRoot を開いた fd を起点にし、確かめられなければ書かずに拒否する ----
// 各試験は専用の場所（root/<名前>/）で完結する。outside は workRoot の外の番兵（中身が変わらないことを確かめる）。
function boundary(name) {
  const base = path.join(root, name);
  const work = path.join(base, 'work');
  const outside = path.join(base, 'outside');
  mkdirSync(work, { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'sentinel'), 'S');
  const intact = () => {
    assert.deepEqual(readdirSync(outside), ['sentinel']);
    assert.equal(readFileSync(path.join(outside, 'sentinel'), 'utf8'), 'S');
  };
  return { base, work, outside, intact };
}
// step で差し替える（その段の直後に一度だけ）。spawn は数えるだけで、実際の起動は 'ok' の擬似ランナー。
function racer(b, mode, step, swap, extraHooks = {}) {
  const spawned = [];
  const hooks = {
    prepareStep: (s) => { if (s === step) swap(); },
    spawn: (cmd, args, o) => { spawned.push(o.cwd); return nodeSpawn(cmd, args, o); },
    ...extraHooks,
  };
  const { r } = make(mode, { workRoot: b.work }, hooks);
  return { r, spawned };
}
const toLink = (p, target) => { renameSync(p, p + '-old'); symlinkSync(target, p); };
const IN = [{ name: 'a', data: U8('A') }];

test('境界: 準備の途中で workRoot が外へのリンクに差し替えられても、外に何も作らない', { timeout: 10000 }, async () => {
  const b = boundary('bd-root');
  const { r } = racer(b, 'ok', 'root-opened', () => toLink(b.work, b.outside));
  const h = r.run({ jobId: 'j1', files: IN });
  await h.result.catch(() => {});
  await h.disposition;
  b.intact();
  // 書いたのは開いた fd の先（元の workRoot）だけ
  assert.equal(readFileSync(path.join(b.work + '-old', 'j1', 'in', 'a'), 'utf8'), 'A');
});

test('境界: workRoot そのものが外へのリンクなら起動せず、外に何も作らない', { timeout: 10000 }, async () => {
  const b = boundary('bd-rootlink');
  const link = path.join(b.base, 'work-link');
  symlinkSync(b.outside, link);
  const spawned = [];
  const { r } = make('ok', { workRoot: link }, { spawn: (...a) => { spawned.push(1); return nodeSpawn(...a); } });
  const h = r.run({ jobId: 'j1', files: IN });
  assert.equal((await rejection(h.result)).code, 'gen_failed');
  assert.deepEqual(await h.disposition, { kind: 'not_started', stopped: true, reason: 'workdir_failed', pid: null, exit: null });
  assert.equal(spawned.length, 0);
  b.intact();
});

test('境界: 作ったジョブのディレクトリ・out/・in/ が外へのリンクに差し替えられたら、書かずに起動しない', { timeout: 10000 }, async () => {
  for (const [step, sub, reason] of [['job-created', '', 'workdir_failed'], ['out-created', 'out', 'input_failed'], ['in-created', 'in', 'input_failed']]) {
    const b = boundary(`bd-${step}`);
    const target = () => path.join(b.work, 'j1', sub);
    const { r, spawned } = racer(b, 'ok', step, () => toLink(target(), b.outside));
    const h = r.run({ jobId: 'j1', files: IN });
    const e = await rejection(h.result);
    assert.equal(e.code, 'gen_failed', step);
    assert.ok(!e.message.includes(b.base), step); // 文にパスを含めない
    const d = await h.disposition;
    assert.equal(d.kind, 'not_started', step); assert.equal(d.reason, reason, step);
    assert.equal(spawned.length, 0, step);
    b.intact();
  }
});

test('境界: 開いた直後に名前が別のディレクトリへ入れ替えられたら（同一性の不一致）、起動しない', { timeout: 10000 }, async () => {
  for (const step of ['job-opened', 'in-opened']) {
    const b = boundary(`bd-${step}`);
    const p = () => path.join(b.work, 'j1', step === 'in-opened' ? 'in' : '');
    const { r, spawned } = racer(b, 'ok', step, () => { renameSync(p(), p().replace(/\/?$/, '-old')); mkdirSync(p()); });
    const h = r.run({ jobId: 'j1', files: IN });
    assert.equal((await rejection(h.result)).code, 'gen_failed', step);
    assert.equal((await h.disposition).kind, 'not_started', step);
    assert.equal(spawned.length, 0, step);
    b.intact();
  }
});

test('境界: 確かめた後に in/ が外へのリンクへ差し替えられても、入力は開いた in/ の fd の先にだけ書かれる', { timeout: 10000 }, async () => {
  const b = boundary('bd-in-checked');
  const inDir = path.join(b.work, 'j1', 'in');
  const { r } = racer(b, 'ok', 'in-checked', () => toLink(inDir, b.outside));
  const h = r.run({ jobId: 'j1', files: IN });
  await h.result.catch(() => {});
  await h.disposition;
  b.intact();
  assert.equal(readFileSync(path.join(inDir + '-old', 'a'), 'utf8'), 'A');
});

test('境界: in/ に外のファイルへのハードリンク・リンクを先に置かれても、上書きせず起動しない', { timeout: 10000 }, async () => {
  for (const kind of ['hard', 'sym']) {
    const b = boundary(`bd-plant-${kind}`);
    const planted = () => path.join(b.work, 'j1', 'in', 'a');
    const sentinel = path.join(b.outside, 'sentinel');
    const { r, spawned } = racer(b, 'ok', 'in-checked', () => (kind === 'hard' ? linkSync(sentinel, planted()) : symlinkSync(sentinel, planted())));
    const h = r.run({ jobId: 'j1', files: IN });
    assert.equal((await rejection(h.result)).code, 'gen_failed', kind);
    assert.equal((await h.disposition).reason, 'input_failed', kind);
    assert.equal(spawned.length, 0, kind);
    b.intact();
  }
});

test('境界: 確かめた後にジョブのディレクトリが外へのリンクへ差し替えられても、out/・in/ は外に作られない', { timeout: 10000 }, async () => {
  const b = boundary('bd-job-checked');
  const jobDir = path.join(b.work, 'j1');
  const { r } = racer(b, 'ok', 'job-checked', () => toLink(jobDir, b.outside));
  const h = r.run({ jobId: 'j1', files: IN });
  await h.result.catch(() => {});
  await h.disposition;
  b.intact();
  assert.deepEqual(readdirSync(jobDir + '-old').sort(), ['in', 'out']);
});

test('境界: /proc/self/fd が使えない・別の場所を指す模擬では、入力の有無によらず何も書かずに起動しない', { timeout: 10000 }, async () => {
  const cases = [['none', () => path.join(root, 'no-such-proc', 'fd')], ['other', null]];
  for (const [kind, fdPathFixed] of cases) {
    for (const files of [IN, undefined]) {
      const b = boundary(`bd-proc-${kind}-${files ? 'in' : 'noin'}`);
      const fdPath = fdPathFixed ?? (() => b.outside); // other: fd 起点のパスが workRoot でない場所（外）を指す
      const spawned = [];
      const { r } = make('ok', { workRoot: b.work }, { fdPath, spawn: (...a) => { spawned.push(1); return nodeSpawn(...a); } });
      const h = r.run({ jobId: 'j1', ...(files ? { files } : {}) });
      assert.equal((await rejection(h.result)).code, 'gen_failed');
      const d = await h.disposition;
      assert.equal(d.kind, 'not_started'); assert.equal(d.reason, 'workdir_failed');
      assert.equal(spawned.length, 0);
      assert.deepEqual(readdirSync(b.work), []);
      b.intact();
    }
  }
});

test('境界: 最初に確かめた workRoot が別のディレクトリに入れ替えられたら、以後は起動しない', { timeout: 10000 }, async () => {
  const b = boundary('bd-pin');
  const { r } = make('ok', { workRoot: b.work });
  await r.run({ jobId: 'j1' }).result;
  renameSync(b.work, b.work + '-old');
  mkdirSync(b.work);
  const h = r.run({ jobId: 'j2' });
  assert.equal((await rejection(h.result)).code, 'gen_failed');
  assert.equal((await h.disposition).reason, 'workdir_failed');
  assert.deepEqual(readdirSync(b.work), []);
});

test('境界: 準備の fd は成功・拒否・例外のどの経路でも閉じる', { timeout: 10000 }, async () => {
  const count = () => readdirSync('/proc/self/fd').length;
  const b = boundary('bd-fd');
  const before = count();
  const ok = make('echo', { ...OUT, workRoot: b.work });
  await ok.r.run({ jobId: 'f1', files: [...IN, { name: 'b', data: U8('B') }] }).result;
  const swapped = racer(b, 'ok', 'in-created', () => toLink(path.join(b.work, 'f2', 'in'), b.outside));
  await rejection(swapped.r.run({ jobId: 'f2', files: IN }).result);
  const thrower = racer(b, 'ok', 'out-opened', () => { throw new Error('x'); });
  await rejection(thrower.r.run({ jobId: 'f3', files: IN }).result);
  await rejection(ok.r.run({ jobId: 'f1', files: IN }).result); // 既存（EEXIST）
  assert.equal(count(), before);
  b.intact();
});
