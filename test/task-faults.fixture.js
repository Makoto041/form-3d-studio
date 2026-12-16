// 試験専用の子プロセスの入口（異常系の合成試験用）。製品のタスクの一覧（shared/tasks.js）をそのまま出し、
// 次の 2 つを足す。製品のコード（server/・shared/・web/）はこのファイルを import しない。
//
//   1. 失敗の注入: 入力に FAULT_KEY（'__fault'）の印があれば、それを外してから、実際の失敗（ヒープ超過・終了・自分への SIGKILL・
//      長い処理）を起こす。印は { mode, phase, gateFile } で、phase が 'after' なら製品のタスクを最後まで実行して出力を作ってから失敗する
//      （途中まで作った出力が応答に混ざらないことの確認用）。gateFile を指定すると、その名前のファイルができるまで失敗を待つ
//      （時間でなく、試験の合図で順序を決める）。印が無い件は、製品のタスクをそのまま呼ぶ。
//   2. 試験用のタスク（fault.* 。製品の一覧には無い）: pid・同時要求の取り違えの確認・ヒープ外の割り当て（Buffer・ArrayBuffer・WASM のメモリ）。
//      ヒープ外の割り当てはこの子の中で行うだけで、親（製品）に上限があることを前提にしない（上限はまだ無い。Phase 6）。
import { existsSync } from 'node:fs';
import { loadKernel } from '../shared/kernel.js';
import { findTask } from '../shared/tasks.js';
import { serveTasks } from '../server/tasks/serve.js';

const FAULT_KEY = '__fault';
const MB = 1048576;
const GATE_MAX_MS = 30_000; // 合図が来ないときに子が居座らないための上限（試験が失敗していても残さない）

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitGate = (file) => {
  if (typeof file !== 'string') return;
  const end = Date.now() + GATE_MAX_MS;
  while (!existsSync(file) && Date.now() < end) sleepMs(5);
};

const MODES = {
  alloc: () => {
    const keep = [];
    for (;;) keep.push(new Array(1e6).fill(Math.random()));
  },
  exit: () => process.exit(3),
  selfkill: () => process.kill(process.pid, 'SIGKILL'),
  throws: () => { throw new Error('secret /home/fixture boom'); },
  spin: () => { for (;;); }, // 時間切れを起こすための無限ループ（親が件ごとの制限時間で止める）
};

/** 最小の手書きの WASM: メモリ 1 ページ（64KiB）を export し、grow(n) = memory.grow(n) を export する。 */
const WASM_GROW = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic, version
  0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f, // type: (i32) -> i32
  0x03, 0x02, 0x01, 0x00, // function: 1 つ（型 0）
  0x05, 0x03, 0x01, 0x00, 0x01, // memory: 最小 1 ページ
  0x07, 0x11, 0x02, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x04, 0x67, 0x72, 0x6f, 0x77, 0x00, 0x00, // export: memory, grow
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x20, 0x00, 0x40, 0x00, 0x0b, // code: local.get 0; memory.grow; end
]);

/** 先頭・末尾・各ページ（4KiB おき）に書き込んだ値の合計（書いた全体を読み戻して確かめる）。 */
function fillAndSum(bytes) {
  for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) & 0xff;
  bytes[bytes.length - 1] = 0x5a;
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4096) sum += bytes[i];
  return sum + bytes[bytes.length - 1];
}

const mbOf = (input) => {
  const mb = input?.mb;
  if (!Number.isInteger(mb) || mb < 1 || mb > 64) throw new RangeError('mb は 1〜64 の整数'); // 試験の入口でも、数十 MB までに制限する
  return mb;
};

const EXTRA = {
  'fault.pid': () => process.pid,
  // 同時要求の取り違えの確認: 印があれば失敗し、無ければ tag と、実行した子の pid を返す。
  'fault.run': (input) => ({ tag: input.tag, pid: process.pid }),
  'fault.buffer': (input) => {
    const bytes = Buffer.alloc(mbOf(input) * MB);
    return { length: bytes.length, sum: fillAndSum(bytes) };
  },
  'fault.arraybuffer': (input) => {
    const bytes = new Uint8Array(new ArrayBuffer(mbOf(input) * MB));
    return { length: bytes.length, sum: fillAndSum(bytes) };
  },
  'fault.wasm': (input) => {
    const mb = mbOf(input);
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(WASM_GROW));
    const before = exports.memory.buffer.byteLength;
    const grown = exports.grow(mb * 16 - before / 65536); // 64KiB のページ。mb MB になるまで増やす
    if (grown === -1) throw new Error('memory.grow が失敗しました');
    const bytes = new Uint8Array(exports.memory.buffer);
    return { length: bytes.length, sum: fillAndSum(bytes) };
  },
};

function withFault(name, fn) {
  return (input) => {
    if (input === null || typeof input !== 'object' || !Object.hasOwn(input, FAULT_KEY)) return fn(input);
    const { [FAULT_KEY]: fault, ...rest } = input;
    const trigger = () => {
      waitGate(fault.gateFile);
      if (!Object.hasOwn(MODES, fault.mode)) throw new Error('unknown fault mode');
      MODES[fault.mode]();
    };
    if (fault.phase === 'after') {
      fn(rest); // 出力を最後まで作る（捨てる）。そのあとで失敗する
      trigger();
      return null;
    }
    trigger();
    return null;
  };
}

serveTasks((name) => {
  if (Object.hasOwn(EXTRA, name)) return withFault(name, EXTRA[name]);
  const product = findTask(name);
  return product ? withFault(name, product) : null;
}, { prepare: loadKernel });
