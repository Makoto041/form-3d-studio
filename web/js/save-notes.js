// 保存の結果を言う文のうち、版の一覧だけから決まる部分（純粋な関数。画面・通信には触れない）。

/** 別の画面が足した版（配列）を言う。1 件: v3／2〜3 件: v3・v4／4 件以上: 連続なら v3〜v6 の 4 件、連続しなければ v3 ほか 3 件。 */
export function newerSentence(versions) {
  const seqs = versions.map((v) => v.seq).sort((a, b) => a - b);
  const tail = 'が保存されています（別の画面での保存）。';
  if (seqs.length <= 3) return `そのあとに ${seqs.map((n) => `v${n}`).join('・')} ${tail}`;
  const consecutive = seqs.every((n, i) => i === 0 || n === seqs[i - 1] + 1);
  return consecutive ? `そのあとに v${seqs[0]}〜v${seqs.at(-1)} の ${seqs.length} 件${tail}` : `そのあとに v${seqs[0]} ほか ${seqs.length - 1} 件${tail}`;
}

/** 自分の版（versionId）より後に足された、この画面の試行（tries）ではない版（古い順ではなく一覧の順）。自分の版が無ければ空。 */
export function foreignAfter(work, versionId, tries) {
  const own = work.versions.find((v) => v.id === versionId);
  return own ? work.versions.filter((v) => v.seq > own.seq && !tries.some((t) => t.versionId === v.id)) : [];
}

/**
 * 自分の版のあとに足された版を言う文。この画面の試行ではない版が確かめられたときだけ「別の画面での保存」と言う。
 * 試行ではない版が無く、先頭（newest）が自分の後の試行（遅れて届いた、この画面の保存かもしれない）のときは、どの画面かを言わない。
 */
export function newerNote(work, versionId, tries, newest) {
  const list = foreignAfter(work, versionId, tries);
  return list.length ? newerSentence(list) : `そのあとに v${newest.seq} が保存されています（どの画面での保存かは確かめていません）。`;
}
