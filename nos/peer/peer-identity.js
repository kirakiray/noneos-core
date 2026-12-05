/**
 * PeerIdentity：本地身份领域对象
 *
 * 负责 ECDSA 密钥、userId、签名，以及随身份保存的公开资料卡片。
 * 不持有网络连接。底层仍复用 identity.js / identity-store.js。
 */
import { identityFromJSON, identityFromKeys, identityToJSON } from "./identity.js";
import { normalizeAccount } from "./accounts.js";
import { PeerCard } from "./card.js";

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
  #account;

  constructor(identity, account = "default") {
    assertIdentity(identity);
    this.#account = normalizeAccount(account);
    identity.card = PeerCard.from(
      identity.card || PeerCard.createDefault(this.#account, identity.userId),
    ).bindIdentity(identity);
    this.#identity = identity;
  }

  static async fromKeys({ publicKey, privateKey } = {}, account = "default") {
    const identity = new PeerIdentity(
      await identityFromKeys({ publicKey, privateKey }),
      account,
    );
    await identity.card.sign(identity);
    return identity;
  }

  /** 仅有公开身份（例如由 SharedWorker 持有私钥时）。 */
  static fromPublic({ userId, publicKey, card } = {}, account = "default") {
    return new PeerIdentity({ userId, publicKey, card }, account);
  }

  static async fromJSON(json, account = "default") {
    const identity = await identityFromJSON(json);
    identity.card = json?.card;
    const wrapped = new PeerIdentity(identity, account);
    await wrapped.card.sign(wrapped);
    return wrapped;
  }

  /**
   * 按账号名从 nos/storage 加载身份；不存在时生成并持久化。
   * 省略账号名时使用 "default"，同一域名下可保存多个账号。
   * identity-store 依赖浏览器存储，动态导入以保证 Node 测试可加载本模块。
   */
  static async ensure(account = "default") {
    const { ensureIdentity } = await import("./identity-store.js");
    return new PeerIdentity(await ensureIdentity(account), account);
  }

  get account() {
    return this.#account;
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

  get card() {
    return this.#identity.card;
  }

  /** @internal 由 Hub / PeerNode 同步卡片时使用 */
  _setCard(card) {
    this.#identity.card = PeerCard.from(card).bindIdentity(this.#identity);
    return this.#identity.card;
  }

  async sign(message) {
    if (!this.hasPrivateKey) {
      throw new Error("PeerIdentity has no private key");
    }
    return this.#identity.sign(message);
  }

  /**
   * 更新公开卡片。
   * 有私钥时会写回 nos/storage；Worker 管理的公开身份由 Hub 负责持久化。
   */
  async updateCard(patch = {}) {
    this.#identity.card.update(patch);
    if (this.hasPrivateKey) {
      const { saveIdentity } = await import("./identity-store.js");
      await saveIdentity(this.#identity, this.#account);
    }
    return this.#identity.card;
  }

  toJSON() {
    const base = this.hasPrivateKey
      ? identityToJSON(this.#identity)
      : this.toPublicJSON();
    return { ...base, card: this.card.toJSON() };
  }

  toPublicJSON() {
    return {
      userId: this.userId,
      publicKey: this.publicKey,
      card: this.card.toJSON(),
    };
  }
}
