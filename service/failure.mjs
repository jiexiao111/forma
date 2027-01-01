export class Failure extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

export class AcceptanceInterrupted extends Failure {
  static hint='正文已写入，审阅结果尚未核对。请检查存储空间和权限，再刷新核对正文与待审列表。'
  constructor() { super(AcceptanceInterrupted.hint,500) }
}
