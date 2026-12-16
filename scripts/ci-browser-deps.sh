#!/usr/bin/env bash
# CI 用: Playwright の Chromium と、その実行に要るシステム側の依存（フォント・共有ライブラリ）を入れる。
# 以前は `npx playwright install --with-deps chromium` 1 行だった。入れるものは同じ（依存の一覧は Playwright の
# install-deps が決めたまま。ここでは写さない）。変えたのは次の 2 点だけ。
#  1. apt-get update の配布元を Ubuntu のものだけにする（ランナーに登録済みの packages.microsoft.com が 403 を返して、
#     試験に無関係なのに全体が止まった: Issue #13）。署名の検証は無効にしない。非公式のミラーも使わない。
#  2. apt の部分に時間の上限を付け、超えたら 1 回だけやり直す（ミラーが 141 kB/s まで遅くなった回があり、
#     36 MB に 4 分 18 秒かかってジョブの上限 10 分を食いつぶした）。やり直しても駄目なら失敗で終わる（成功には見せない）。
#     限界: ミラーはランナーごとに決まるようなので、やり直しても同じ遅いミラーを引く見込み（推定）。その回は、
#     試験を途中まで走らせて 10 分で取り消される代わりに、約 3 分で「準備の失敗」として終わる（原因が分かる形で早く止める）。
#     遅いミラーそのものは、この手順では直らない。
# 環境変数（試験・調整用）: ATTEMPT_TIMEOUT（秒、既定 75）、APT_SOURCES_DIR（既定 /etc/apt/sources.list.d）、
#   CI_DEPS_DRY_RUN=1（Chromium も依存も入れず、apt が見る配布元の一覧だけを出して終わる）。
set -euo pipefail

ATTEMPT_TIMEOUT="${ATTEMPT_TIMEOUT:-75}"
SRC_DIR="${APT_SOURCES_DIR:-/etc/apt/sources.list.d}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/sources.list.d"

# Ubuntu の配布元（archive.ubuntu.com 系・ランナーのミラー一覧 apt-mirrors.txt）だけを残す
kept=0
shopt -s nullglob
for f in "$SRC_DIR"/*.sources "$SRC_DIR"/*.list; do
  if grep -Eq 'ubuntu\.com|apt-mirrors\.txt' "$f" && ! grep -q 'packages\.microsoft\.com' "$f"; then
    cp "$f" "$work/sources.list.d/"
    kept=$((kept + 1))
  else
    echo "apt の配布元から外す（試験に不要）: $(basename "$f")"
  fi
done
shopt -u nullglob
if [ "$kept" -eq 0 ]; then
  echo "Ubuntu の配布元の定義が $SRC_DIR に見つからない。想定と違うイメージ。" >&2
  exit 1
fi

cat > "$work/apt.conf" <<CONF
Dir::Etc::sourceparts "$work/sources.list.d";
Acquire::http::Timeout "20";
Acquire::Retries "2";
CONF

if [ "${CI_DEPS_DRY_RUN:-}" = 1 ]; then
  APT_CONFIG="$work/apt.conf" apt-get update --print-uris
  exit 0
fi

# ブラウザ本体の取得（apt は使わない）
npx --no-install playwright install chromium

# システム側の依存（apt）。root で動かし、設定は環境変数で渡す（sudo は環境を引き継がないため明示する）
for attempt in 1 2; do
  if timeout -k 10 "$ATTEMPT_TIMEOUT" sudo env "PATH=$PATH" "APT_CONFIG=$work/apt.conf" npx --no-install playwright install-deps chromium; then
    exit 0
  fi
  echo "依存の導入が成功しなかった（$attempt 回目、上限 ${ATTEMPT_TIMEOUT} 秒）。" >&2
  if [ "$attempt" -eq 1 ]; then
    echo "1 回だけやり直す。" >&2
    # 上限で打ち切った場合に dpkg が途中で止まっていても、やり直せるようにする
    sudo dpkg --configure -a || true
  fi
done
echo "依存の導入に 2 回失敗した。" >&2
exit 1
