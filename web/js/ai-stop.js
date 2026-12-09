// 上限で AI が止まったときの、送信を止めるかどうかの判定（画面から切り離した純粋な関数）。
// 最終の判定は常にサーバー。ここは「同じ失敗を繰り返させない」ための手がかりで、課金の歯止めはサーバー側にある。
// 予算の拒否は、要求ごとの予約額（画像つきは大きい）で決まる。画像つきの要求が拒否されても、
// 画像を外した要求が通るかはサーバーにしか分からないので、その場合に限り送信を止めずサーバーに任せる。
// 日次の回数上限など、要求の中身で結果が変わらない停止は、従来どおり止める。
export function makeAiStop(code, budget, hadImage) {
  return { code, budget: budget ?? null, image: Boolean(hadImage) };
}

export function aiStopBlocks(stop, hasImage) {
  if (!stop) return false;
  if (stop.code === 'budget_exceeded' && stop.image && !hasImage) return false;
  return true;
}
