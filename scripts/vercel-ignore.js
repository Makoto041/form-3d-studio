// Vercel の Ignored Build Step（vercel.json の ignoreCommand）。終了コード 0 = ビルドをスキップ、1 = ビルド続行。
// 環境変数 FORM_PREVIEW_PROTECTED が "1" のときだけビルドする（fail-closed）。
// この変数は秘密ではなく、「Deployment Protection を設定済み」という本人の合図。
const protectedOn = process.env.FORM_PREVIEW_PROTECTED === '1';
if (protectedOn) {
  console.log('[vercel-ignore] FORM_PREVIEW_PROTECTED=1: ビルドを続行します');
  process.exit(1);
}
console.log('[vercel-ignore] FORM_PREVIEW_PROTECTED が 1 ではないためビルドをスキップします（保護の設定前は URL を作らない）');
process.exit(0);
