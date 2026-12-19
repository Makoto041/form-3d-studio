// 試験専用の親プロセス: 通知の関数が async で拒否しても、プールは落ちず、件の流れも変わらない。
// 使い方: node task-asyncnotify.fixture.js <mode>（mode: reject | thenGetter | thenThrows | unclassified）。結果を標準出力に JSON で出す。
import { createTaskPoolForTest } from '../server/tasks/pool.js';

const mode = process.argv[2];
const WORKER = new URL('./task-worker.fixture.js', import.meta.url);
const events = [];
const calls = { dispatch: 0, disposition: 0 };
const bad = {
  reject: () => Promise.reject(new Error('secret-token-123')),
  thenGetter: () => ({ get then() { throw new Error('secret-token-123'); } }),
  thenThrows: () => ({ then() { throw new Error('secret-token-123'); } }),
  unclassified: () => Promise.reject(new Error('secret-token-123')),
}[mode];
const pool = createTaskPoolForTest({
  workerFile: WORKER, checkHeap: false, size: 1,
  onEvent: (e) => events.push(e),
  ...(mode === 'unclassified' ? { classify: () => false } : {}),
});
const first = await pool.run('echo', 1, {
  onDispatch: async () => { calls.dispatch += 1; return bad(); },
  onDisposition: async () => { calls.disposition += 1; return bad(); },
}).then((v) => ({ ok: v }), (e) => ({ code: e.code }));
const second = await pool.run('echo', 2).then((v) => ({ ok: v }), (e) => ({ code: e.code }));
await pool.close();
await new Promise((r) => setTimeout(r, 50));
console.log(JSON.stringify({ first, second, calls, events: events.filter((e) => e.event === 'task_notify') }));
