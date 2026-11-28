/**
 * PeerIdentity：本地身份领域对象
 *
 * 只负责 ECDSA 密钥、userId 与签名，不持有网络连接。
 * 底层仍复用 identity.js / identity-store.js 的既有实现。
 */
import { identityFromJSON, identityFromKeys, identityToJSON } from "./identity.js";

const assertIdentity = (identity) => {
  if (!identity?.userId || !identity.publicKey) {
    throw new TypeError("identity requires userId and publicKey");
  }
  if (identity.privateKey !== undefined && typeof identity.sign !== "function") {
    throw new TypeError("identity with privateKey requires sign()");
  }
};

export class PeerIdentity {
  #identity;

  constructor(identity) {
    assertIdentity(identity);
    this.#identity = identity;
  }

  static async fromKeys({ publicKey, privateKey } = {}) {
    return new PeerIdentity(await identityFromKeys({ publicKey, privateKey }));
  }

  /** 仅有公开身份（例如由 SharedWorker 持有私钥时）。 */
  static fromPublic({ userId, publicKey } = {}) {
    return new PeerIdentity({ userId, publicKey });
  }

  static async fromJSON(json) {
    return new PeerIdentity(await identityFromJSON(json));
  }

  /**
   * 按账号名从 nos/storage 加载身份；不存在时生成并持久化。
   * 省略账号名时使用 "default"，同一域名下可保存多个账号。
   * identity-store 依赖浏览器存储，动态导入以保证 Node 测试可加载本模块。
   */
  static async loadOrCreate(account = "default") {
    const { loadOrCreateIdentity } = await import("./identity-store.js");
    return new PeerIdentity(await loadOrCreateIdentity(account));
  }

  get userId() {
    return this.#identity.userId;
  }

  get id() {
    return this.#identity.userId;
  }

  get publicKey() {
    return this.#identity.publicKey;
  }

  /** 私钥仅用于传递给 Hub / 底层签名，不参与业务展示。 */
  get privateKey() {
    return this.#identity.privateKey;
  }

  get hasPrivateKey() {
    return typeof this.#identity.sign === "function";
  }

  async sign(message) {
    if (!this.hasPrivateKey) {
      throw new Error("PeerIdentity has no private key");
    }
    return this.#identity.sign(message);
  }

  toJSON() {
    return this.hasPrivateKey
      ? identityToJSON(this.#identity)
      : this.toPublicJSON();
  }

  toPublicJSON() {
    return { userId: this.userId, publicKey: this.publicKey };
  }
}
