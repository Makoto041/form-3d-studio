// 検証用の Worker。書き出しと同じ解像度で形を作り、肉厚・すき間・重なりを実測する。
// 数百 ms〜1 秒ほどかかるので、画面のスレッド（スライダーや回転）を止めないよう別スレッドで行う。
// 頼まれた設計が次々に変わるときは、途中のものを飛ばして最新の 1 件だけを計算する。
import { buildDesign, reportDesign } from '/shared/design.js';
import { loadKernel } from '/shared/kernel.js';

let latest = null;
let running = false;

async function run() {
  running = true;
  while (latest) {
    const job = latest;
    latest = null;
    try {
      await loadKernel();
      const design = buildDesign(job.spec, 'export', { measure: true });
      self.postMessage({ json: job.json, key: job.key, report: reportDesign(job.spec, job.printer, design) });
    } catch (error) {
      self.postMessage({ json: job.json, key: job.key, error: String(error?.message ?? error) });
    }
    await new Promise((resolve) => setTimeout(resolve, 0)); // 計算中に届いた依頼を受け取る
  }
  running = false;
}

self.onmessage = ({ data }) => {
  latest = data;
  if (!running) run();
};
