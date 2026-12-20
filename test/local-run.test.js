import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, readdirSync, readFileSync as rf, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalRunner, createLocalRunnerForTest } from '../server/gen/local-run.js';

const FIXTURE = fileURLToPath(new URL('./local-run.fixture.js', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'localrun-'));
const runners = [];
const pids = new Set();
let seq = 0;

function make(mode, over = {}, hooks) {
  const out = path.join(root, `o${++seq}`);
  const config = { command: process.execPath, args: [FIXTURE, mode, out], workRoot: path.join(root, 'work'), timeoutMs: 5000, stopConfirmMs: 2000, ...over };
  const r = hooks ? createLocalRunnerForTest(config, hooks) : createLocalRunner(config);
  runners.push(r);
  return { r, out };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFile(f) { for (let i = 0; i < 300 && !existsSync(f); i++) await sleep(20); return readFileSync(f, 'utf8'); }
async function rejection(p) { try { await p; } catch (e) { return e; } assert.fail('拒否されるはず'); }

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
  assert.equal(alive(Number(readFileSync(out + '.pid', 'utf8'))), false);
});

test('取り消し: gen_cancelled、孫も消える', async () => {
  const { r, out } = make('grandchild-hang');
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

test('孫を残して自分は終わる: グループが止められ stopped:true', async () => {
  const { r, out } = make('grandchild-leave');
  const h = r.run({ jobId: 'g1' });
  await h.result; // 自分は 0 終了
  const d = await h.disposition;
  assert.equal(d.kind, 'exited'); assert.equal(d.stopped, true);
  const gpid = Number(readFileSync(out + '.gpid', 'utf8'));
  pids.add(gpid);
  assert.equal(alive(gpid), false);
});

test('止まらない signalGroup: unconfirmed・stopped:false', async () => {
  const { r, out } = make('hang', { timeoutMs: 200, stopConfirmMs: 300 }, { signalGroup: () => {} });
  const h = r.run({ jobId: 'u1' });
  const pid = Number(await waitFile(out + '.pid'));
  pids.add(pid);
  const e = await rejection(h.result);
  assert.equal(e.code, 'gen_timeout');
  const d = await h.disposition;
  assert.equal(d.kind, 'unconfirmed'); assert.equal(d.stopped, false);
  assert.equal(await Promise.race([h.disposition, sleep(50)]) === d, true);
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
  await rejection(h1.result);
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
  for (const bad of ['../x', 'a/b', '', 'a b', 'x'.repeat(65), 5, undefined]) {
    const h = r.run({ jobId: bad });
    assert.equal((await rejection(h.result)).code, 'gen_failed');
    assert.equal((await h.disposition).kind, 'not_started');
  }
});

test('close のあとの run は not_started', async () => {
  const { r } = make('ok');
  await r.close();
  const h = r.run({ jobId: 'z1' });
  await rejection(h.result);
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
