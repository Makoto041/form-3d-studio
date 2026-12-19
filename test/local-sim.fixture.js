// ローカル生成ランナー（自宅の GPU などで動かす形状生成）を模した、決定論的な偽プロバイダーの工場。試験専用。
// GPU・モデル・外部通信・実際の生成は一切使わない。実際のランナーの失敗の仕方（時間切れ・中止・異常終了・メモリ不足・
// 未対応環境・壊れた出力・上限超過の出力）を、鍵も実時間の待ちも無しで再現し、生成 → 取り込み → 検査 → 資産化の経路の
// 失敗側を回帰試験で固定するためのもの。試験専用なので test/ に置く（Docker イメージに入らない）。本番の registry.js・config.js は変えない。
// 試験が createGenProviders の extra（startTestApp の genProviders）に渡して差し込む。
// 契約は既存のプロバイダーと同じ: { descriptor, generate({ prompt, image, signal }) } → { bytes, model, license, note }。
import { createHash } from 'node:crypto';
import { toGlb } from '../shared/geometry/export.js';
import { MESH_LIMITS } from '../shared/mesh/formats.js';
import { defineProvider } from '../shared/gen/providers.js';
import { blobMesh } from '../server/gen/mock.js';

export const LOCAL_SIM_MODEL = 'local-sim-v1';
export const LOCAL_SIM_NOTE = '模擬のローカル生成ランナーです。実際の生成モデル・GPU は使っていません（決まった作り方の形を返し、指示や画像の内容は形の種にだけ使います）。';

/** 振る舞いの一覧（setMode で切り替える）。 */
export const LOCAL_SIM_MODES = Object.freeze([
  'success', // 指示文と画像のバイト列から決まる種の形を返す
  'hang', // 中止されるまで待つ。中止されたら速やかに打ち切る（aborted で観測）。中止の信号で Promise を拒否した時点で active も減る（= 決着と終了が同時。同一プロセス内の呼び出しの形。実の子プロセスのランナーとは違う）
  'early-settle', // 中止の信号で Promise を即座に拒否するが、ランナー（プロセス）の終了は後から来る（exit() で終了。それまで active は減らない）。server/tasks/pool.js の discard（reject してから kill し、close を待たない）と同じ形
  'ignore-abort', // 中止を無視して待ち続け、release() の後に正常な結果を返す（時間切れのあとに届く結果）。保留は呼び出しごと（release() はその時点で保留中の呼び出しだけを解く。以後の呼び出しは、また保留される）
  'crash', // ランナーの異常終了（例外）
  'oom', // メモリ不足を模した失敗（例外）
  'corrupt', // GLB として読めない出力
  'too-many-faces', // 面数が取り込みの上限（MESH_LIMITS.maxTriangles）を超える出力
  'extreme-size', // 無次元でなく極端な大きさ（座標の絶対値の上限を超える）
]);

function seedOf(prompt, image) {
  const hash = createHash('sha256').update(String(prompt)).update('\u0000');
  if (image?.data) hash.update(Buffer.from(image.data, 'base64'));
  return hash.digest().readUInt32BE(0);
}

const glbOf = (mesh, scale = 1000) => new Uint8Array(toGlb({ v: mesh.v.map((p) => p.map((x) => x * scale)), f: mesh.f }, { name: 'local-sim' }));

function tooManyFaces() {
  // 頂点 3 つの面を上限 +1 枚並べる（面の数だけを超えさせる。形としての意味は無い）。
  const f = Array.from({ length: MESH_LIMITS.maxTriangles + 1 }, () => [0, 1, 2]);
  return glbOf({ v: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], f }, 10);
}

/**
 * @param {object} [options]
 * @param {string} [options.id]
 * @param {string} [options.mode]  LOCAL_SIM_MODES のいずれか（後から setMode で変えられる）
 * @param {string|null} [options.unavailableReason]  文字列なら「未対応環境」（available: false とその理由）。例: 'GPU が見つかりません。' 'VRAM が足りません（必要 24GB、実際 8GB）。'
 * @param {boolean} [options.mock]  descriptor.mock（既定 true）。false にすると「mock を名乗らない無料のローカル方式」の記帳の扱いを試せる
 * @param {string} [options.salt]  種に足す文字列（試験ごとに形を変えたいとき）
 */
export function createLocalSimProvider({ id = 'local-sim', mode = 'success', unavailableReason = null, mock = true, salt = '' } = {}) {
  const check = (m) => { if (!LOCAL_SIM_MODES.includes(m)) throw new Error(`未知の振る舞いです: ${String(m)}`); };
  check(mode);
  if (unavailableReason !== null && (typeof unavailableReason !== 'string' || !unavailableReason.trim())) throw new Error('unavailableReason は空でない文字列か null です。');
  let lingering = 0; // early-settle で Promise は決着したが、まだ終了していないランナーの数
  let waiting = []; // ignore-abort で保留中の呼び出しの解除関数（呼び出しごと）
  const provider = {
    mode,
    calls: 0,
    /** 中止の信号を受け取って打ち切った回数（hang）／受け取ったが無視した回数（ignore-abort）。 */
    aborted: 0,
    ignoredAbort: 0,
    /** 返した出力の記録（試験の突き合わせ用）。 */
    returned: [],
    /** 同時に動いているランナー（generate の呼び出し）の数と、その最大。 */
    active: 0,
    maxActive: 0,
    descriptor: defineProvider({
      id,
      tier: 'creative',
      label: 'ローカル生成（模擬）',
      output: 'mesh',
      accepts: { text: true, image: true },
      paid: false,
      costUsd: 0,
      available: unavailableReason === null,
      unavailableReason: unavailableReason ?? undefined,
      mock,
      sendsDataOut: false,
    }),
    setMode(next) { check(next); provider.mode = next; },
    /** ignore-abort の保留を解く（時間切れのあとに結果を届ける）。 */
    /** early-settle の「プロセスの終了」を起こす（Promise の決着より後に来る終了）。active が減る。 */
    exit() { provider.active -= lingering; lingering = 0; },
    release() { const pending = waiting; waiting = []; for (const resolve of pending) resolve(); },
    async generate(input) {
      provider.calls += 1;
      provider.active += 1;
      provider.maxActive = Math.max(provider.maxActive, provider.active);
      const early = provider.mode === 'early-settle';
      try { return await run(input); } finally { if (early) lingering += 1; else provider.active -= 1; }
    },
  };
  const run = async ({ prompt, image, signal }) => {
    const done = (bytes) => { provider.returned.push(bytes); return { bytes, model: LOCAL_SIM_MODEL, license: null, note: LOCAL_SIM_NOTE }; };
    switch (provider.mode) {
      case 'success':
        return done(glbOf(blobMesh(seedOf(`${salt}${prompt}`, image))));
      case 'hang':
      case 'early-settle':
        return new Promise((_, reject) => {
          const stop = () => { provider.aborted += 1; reject(new Error('中止されました。')); };
          if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
        });
      case 'ignore-abort':
        signal?.addEventListener('abort', () => { provider.ignoredAbort += 1; }, { once: true });
        await new Promise((resolve) => { waiting.push(resolve); });
        return done(glbOf(blobMesh(seedOf(`${salt}${prompt}`, image))));
      case 'crash':
        throw new Error('ランナーが異常終了しました（終了コード 139）。/secret/runner/path');
      case 'oom':
        throw new Error('CUDA out of memory（模擬）。/secret/runner/path');
      case 'corrupt':
        return done(new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff])); // 'glTF' の頭だけ
      case 'too-many-faces':
        return done(tooManyFaces());
      case 'extreme-size':
        return done(glbOf(blobMesh(seedOf(`${salt}${prompt}`, image)), 1e12));
      default:
        throw new Error('未知の振る舞いです。');
    }
  };
  return provider;
}
