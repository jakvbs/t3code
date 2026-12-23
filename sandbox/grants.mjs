import * as NodeCrypto from "node:crypto";

// All grants die with the transport. Only OFF starts a cooldown. Revoke always wins.
export class SessionGrants {
  #entries = new Map();
  #epoch = NodeCrypto.randomUUID();
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  status(id) {
    const row = this.#entries.get(id);
    return {
      enabled: row?.enabled ?? false,
      revision: row?.revision ?? this.#epoch,
      retryMs: Math.ceil(Math.max(0, (row?.until ?? 0) - this.now())),
    };
  }
  begin(id, expected) {
    const state = this.status(id);
    if (
      state.enabled ||
      state.retryMs > 0 ||
      state.revision !== expected ||
      this.#entries.get(id)?.pending
    )
      return;
    const token = NodeCrypto.randomUUID();
    this.#entries.set(id, { revision: token, pending: true });
    return token;
  }
  complete(id, token) {
    const row = this.#entries.get(id);
    if (!row?.pending || row.revision !== token) return false;
    this.#entries.set(id, { enabled: true, revision: NodeCrypto.randomUUID() });
    return true;
  }
  revoke(id) {
    const old = this.#entries.get(id);
    if (!old?.enabled && !old?.pending) return false;
    this.#entries.set(id, { revision: NodeCrypto.randomUUID(), until: this.now() + 10000 });
    return true;
  }
  reset() {
    this.#entries.clear();
    this.#epoch = NodeCrypto.randomUUID();
  }
}
