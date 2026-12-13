// API の失敗を表す。code で分岐できるようにする（サーバーでも、端末内の保存でも同じ形）。
export class ApiError extends Error {
  // details: サーバーの error.details（無ければ null）。中身は信用しない（読む側が厳格に検証する）
  constructor(code, message, status = 0, details = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
