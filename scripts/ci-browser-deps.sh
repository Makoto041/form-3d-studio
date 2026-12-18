#!/usr/bin/env bash
# CI 用: Playwright の Chromium と、その実行に要るシステム側の依存（フォント・共有ライブラリ）を入れる。
# 以前は `npx playwright install --with-deps chromium` 1 行だった。入れるものは同じ（依存の一覧は Playwright の
# install-deps が決めたまま。ここでは写さない）。変えたのは次の 3 点。
#  1. apt-get update の配布元を Ubuntu のものだけにする（ランナーに登録済みの packages.microsoft.com が 403 を返して、
#     試験に無関係なのに全体が止まった: Issue #13）。署名の検証は無効にしない。非公式のミラーも使わない。
#     sources.list.d の定義を選んで一時の場所へ写し（Dir::Etc::sourceparts）、そのうえで **実際に apt が取りに行く先**を
#     `apt-get update --print-uris`（取得はしない）で取り出して確かめる。Ubuntu 公式（*.ubuntu.com）以外が 1 つでもあれば
#     何も入れずに失敗する。/etc/apt/sources.list 本体は差し替えず、そのまま読ませる（空に差し替えると、本体に Ubuntu の
#     定義があるイメージで取得先が消えるため。代わりに本体が出す取得先も同じ確認に通す）。
#  2. apt の部分に時間の上限を付け、超えたら 1 回だけやり直す（ミラーが 141 kB/s まで遅くなった回があり、
#     36 MB に 4 分 18 秒かかってジョブの上限 10 分を食いつぶした）。やり直しても駄目なら失敗で終わる（成功には見せない）。
#     やり直しの前の後始末（dpkg --configure -a）にも上限を付け、失敗・時間切れならやり直さずに失敗で終わる。
#     限界: ミラーはランナーごとに決まるようなので、やり直しても同じ遅いミラーを引く見込み（推定）。その回は、
#     試験を途中まで走らせて 10 分で取り消される代わりに、早く「準備の失敗」として終わる（原因が分かる形で早く止める）。
#     遅いミラーそのものは、この手順では直らない。
#  3. Chromium の取得にも上限を付ける（通常は準備全体で約 21 秒。上限は 180 秒で、通常の約 8 倍以上の余裕）。
#
# 各段の上限（timeout -k のとおり: 本体の上限 + 打ち切れないときに KILL するまでの猶予）。
# KILL が届くのは、timeout の直下の子が TERM で終わらないときだけ。直下の子が TERM で終わると、TERM を無視する子孫が
# 孤児で残り得る（待つ時間の上限は変わらない）。それが dpkg のロックを持っていれば、後始末が失敗して、やり直さずに止まる見込み（未検証）。
#   取得先の確認  30 + 5   = 35 秒（apt-get update --print-uris。取得しないので通常は 1 秒未満）
#   Chromium      180 + 10 = 190 秒（CHROMIUM_TIMEOUT）
#   apt の 1 回   75 + 10  = 85 秒（ATTEMPT_TIMEOUT。最大 2 回）
#   後始末        30 + 5   = 35 秒（CLEANUP_TIMEOUT。1 回目の失敗のあとに 1 回だけ）
# 最悪時の合計（上限）= 35 + 190 + 85 + 35 + 85 = 430 秒（約 7 分 10 秒）。75 秒は apt の 1 回の上限であって、全体の上限ではない。
# この合計にはジョブの前の手順（checkout・npm ci）は含まない。どの段にも掛からない所要（シェル自身）は無視できる程度。
# 最後の砦はジョブの上限 10 分。
#
# 環境変数（試験・調整用）: ATTEMPT_TIMEOUT・CLEANUP_TIMEOUT・CHROMIUM_TIMEOUT・URI_CHECK_TIMEOUT（秒）、
#   APT_SOURCES_DIR（既定 /etc/apt/sources.list.d）、
#   CI_DEPS_DRY_RUN=1（Chromium も依存も入れず、取得先の一覧と確認の結果だけを出して終わる）。
set -euo pipefail
# ログに出す外部由来の文字列（取得先・ミラー一覧の行や場所・解釈できない行）は、下の mask_url か固定文だけを通す。
# 公開リポジトリの CI ログに秘密を残さないため。xtrace（set -x・SHELLOPTS・bash -x）が有効でも、実行内容を出さない。
set +x

ATTEMPT_TIMEOUT="${ATTEMPT_TIMEOUT:-75}"
CLEANUP_TIMEOUT="${CLEANUP_TIMEOUT:-30}"
CHROMIUM_TIMEOUT="${CHROMIUM_TIMEOUT:-180}"
URI_CHECK_TIMEOUT="${URI_CHECK_TIMEOUT:-30}"
SRC_DIR="${APT_SOURCES_DIR:-/etc/apt/sources.list.d}"

# URL の形の文字列を標準入力から読み、認証情報（://user:pass@。パスワードに @ が入っても最後の @ まで）と、
# クエリ・フラグメント（?token=… ・ #…）以降を伏せて出す。外部由来の URL をログに出すときは必ずこれを通す。
# 順序: ① 権限部（最初の / まで）の最後の @ まで ② クエリ・フラグメント以降 ③ そのほかの「…@」（:// のない scheme:user:pass@host や //user:pass@host）。
# 限界: URL のパスの中に入った秘密（https://host/<token>/…）は伏せない。解釈できない行は、これを通さず固定文と件数だけにする。
mask_url() { sed -E -e 's|://[^/]*@|://***@|g' -e "s|[?#][^' ]*|?***|g" -e 's|[^/ ]*@|***@|g'; }
# 拒否文に出す取得先の説明: スキームと、素直なホスト（英数字・. ・-・数字のポート）だけ。認証情報や区切りの崩れた文字列（行の切れ目で
# 認証情報が途中で切れた形を含む）は、素直なホストの形でなければ出さない。URL の全体は出さない（一覧の出力には mask_url を通して出る）。
describe_uri() {
  local u="$1" scheme host
  scheme="$(safe_name "${u%%:*}")"
  host="${u#*://}"; host="${host%%/*}"
  if [[ "$u" == *://* && "$host" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then echo "スキーム: $scheme、ホスト: $host"; else echo "スキーム: $scheme、ホストは表示しない"; fi
}
# ファイル名などを、英数字と . _ - 以外を ? に置き換えて出す（外部由来の名前用）
safe_name() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '?'; }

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
    echo "apt の配布元から外す（試験に不要）: $(safe_name "$(basename "$f")")"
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

# --- 実行時に有効な取得先の確認（取得はしない） ---
# 許可: http(s)://（*.)ubuntu.com/ だけ。ミラー一覧（mirror+file: / file:）は、一覧の中身を読んで、すべて同じ条件を満たすこと。
# 拒否: 上に当てはまらない http(s) の取得先、中身が Ubuntu だけでない・読めない・空・見つからないミラー一覧、
#       スキームが読める別の書き方（mirror+http(s):// ・ tor+… ・ mirror:// ・ ftp:// など。取りに行く先を確かめられない）。
# スキームが読めない行だけは拒否せず「確認できなかった」と出す。ただし、確認できて Ubuntu と分かった取得先が 1 つもなければ失敗にする。
# 伏せる範囲: 認証情報・クエリ・フラグメント・apt の標準エラー（全行を mask_url に通して最大 20 行）・解釈できない行（固定文と件数だけ）。
#   限界: URL のパスの中の秘密は伏せない。ミラー一覧のパスは取得先の一覧に出る。
# 保証の範囲: 確かめるのは設定された取得先の URI。HTTP のリダイレクト先までは見ない（完全性は署名の検証が守る）。
# ホストの後ろに必ず / を要求する（$ で終わりにしない）。確認側が ' ・空白・# で区切った所と、apt が URI を読む区切り（://
# の後の最初の / までが権限部）とが食い違うと、確認側だけ Ubuntu と読む文字列が通り得るため。
ubuntu_url_ok() { [[ "$1" =~ ^https?://([A-Za-z0-9-]+\.)*ubuntu\.com(:[0-9]+)?/ ]]; }

check_mirror_list() { # $1: ミラー一覧のパス
  local list="$1" line url n=0
  [ -r "$list" ] || { echo "ミラー一覧を読めない（パスは取得先の一覧にある）" >&2; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"; read -r url _ <<< "$line" || true
    [ -n "${url:-}" ] || continue
    if ! ubuntu_url_ok "$url"; then
      if [[ "$url" =~ ^[A-Za-z0-9+.-]+:// ]]; then
        echo "ミラー一覧に Ubuntu 以外の取得先がある: $(describe_uri "$url")（一覧のパスは取得先の一覧にある）" >&2
      else
        echo "ミラー一覧に Ubuntu 以外の、解釈できない行がある（内容は出さない）" >&2
      fi
      return 1
    fi
    n=$((n + 1))
  done < "$list"
  [ "$n" -gt 0 ] || { echo "ミラー一覧が空（パスは取得先の一覧にある）" >&2; return 1; }
}

# apt の標準エラーは直接流さず、いったん受けて、すべての行を mask_url に通して最大 20 行まで出す（設定の誤りの診断のため。
# エラー文に認証情報つきの URL が入り得るので、伏せる処理を通さない生の出力は作らない）
show_apt_err() {
  [ -s "$work/apt.err" ] || return 0
  head -n 20 "$work/apt.err" | mask_url >&2 || true
  local total
  total="$(grep -c '' "$work/apt.err" || true)"
  [ "${total:-0}" -le 20 ] || echo "apt の出力はほかに $((total - 20)) 行ある（内容は出さない）" >&2
}
uris="$(timeout -k 5 "$URI_CHECK_TIMEOUT" env "APT_CONFIG=$work/apt.conf" apt-get update --print-uris 2> "$work/apt.err")" || {
  show_apt_err
  echo "取得先の確認（apt-get update --print-uris）に失敗した。何も入れずに止める。" >&2
  exit 1
}
show_apt_err
# ログには、URI に認証情報（user:pass@）やクエリが入っていても出さない（公開リポジトリの CI ログに残るため）。
# http(s)・mirror+file・file の取得先の行だけを伏せて出し、それ以外の行（スキームなし・ほかの形式・取得先でない行）は件数だけにする
sed -nE "/^'(https?:\/\/|mirror\+file:|file:)/p" <<< "$uris" | mask_url
other_n="$(sed -nE "/^'(https?:\/\/|mirror\+file:|file:)/!p" <<< "$uris" | grep -c . || true)"
[ "${other_n:-0}" -eq 0 ] || echo "取得先の出力に解釈できない行が $other_n 件ある（内容は出さない）"

verified=0
unverified=0
bad=0
while IFS= read -r line; do
  [[ "$line" == \'* ]] || continue
  uri="${line#\'}"; uri="${uri%%\'*}"
  case "$uri" in
    http://* | https://*)
      if ubuntu_url_ok "$uri"; then
        verified=$((verified + 1))
      else
        echo "意図しない取得先（Ubuntu 公式ではない）: $(describe_uri "$uri")" >&2
        bad=$((bad + 1))
      fi ;;
    mirror+file:* | file:*)
      path="${uri#mirror+}"; path="${path#file:}"; path="${path%%/dists/*}"
      path="${path#//}"
      if [ -f "$path" ]; then
        if check_mirror_list "$path"; then verified=$((verified + 1)); else bad=$((bad + 1)); fi
      else
        echo "意図しない取得先（ミラー一覧の実体が見つからない）" >&2
        bad=$((bad + 1))
      fi ;;
    *)
      # スキームが読める別の書き方（mirror+http(s):// ・ tor+http:// ・ mirror:// ・ ftp:// ・大文字の HTTP:// など）は、
      # 取りに行く先を確かめられないので拒否する。スキームが読めない行だけ「確認できなかった」とする
      if [[ "$uri" =~ ^[A-Za-z0-9+.-]+: ]]; then
        echo "意図しない取得先（許可していない形式。$(describe_uri "$uri")）" >&2
        bad=$((bad + 1))
      else
        echo "確認できなかった（形式が読めない行。内容は出さない）" >&2
        unverified=$((unverified + 1))
      fi ;;
  esac
done <<< "$uris"
echo "取得先の確認: Ubuntu と確認できた $verified 件、確認できなかった $unverified 件、意図しない $bad 件"
if [ "$bad" -gt 0 ]; then
  echo "意図しない取得先があるため、何も入れずに失敗にする。" >&2
  exit 1
fi
if [ "$verified" -eq 0 ]; then
  echo "Ubuntu の取得先を 1 つも確認できなかったため、何も入れずに失敗にする。" >&2
  exit 1
fi

if [ "${CI_DEPS_DRY_RUN:-}" = 1 ]; then
  exit 0
fi

# ブラウザ本体の取得（apt は使わない）。上限は通常の約 8 倍以上。超えたら失敗（やり直しはしない）
timeout -k 10 "$CHROMIUM_TIMEOUT" npx --no-install playwright install chromium

# システム側の依存（apt）。root で動かし、設定は環境変数で渡す（sudo は環境を引き継がないため明示する）
# 時間の上限（timeout）は sudo の内側で動かす。外側に置くと、一般ユーザーの timeout は root で動く sudo とその子に
# シグナルを送れず（権限がない）、上限が効かないおそれがあるため。
for attempt in 1 2; do
  if sudo timeout -k 10 "$ATTEMPT_TIMEOUT" env "PATH=$PATH" "APT_CONFIG=$work/apt.conf" npx --no-install playwright install-deps chromium; then
    exit 0
  fi
  echo "依存の導入が成功しなかった（$attempt 回目、上限 ${ATTEMPT_TIMEOUT} 秒）。" >&2
  if [ "$attempt" -eq 1 ]; then
    echo "1 回だけやり直す。" >&2
    # 上限で打ち切った場合に dpkg が途中で止まっていても、やり直せるようにする。後始末が失敗・時間切れなら、やり直さずに失敗で終わる
    if ! sudo timeout -k 5 "$CLEANUP_TIMEOUT" dpkg --configure -a; then
      echo "後始末（dpkg --configure -a）が失敗または時間切れ（上限 ${CLEANUP_TIMEOUT} 秒）。やり直さずに失敗で終わる。" >&2
      exit 1
    fi
  fi
done
echo "依存の導入に 2 回失敗した。" >&2
exit 1
