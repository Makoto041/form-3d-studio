// API の失敗を表す。code で分岐できるようにする（サーバーでも、端末内の保存でも同じ形）。
export class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
