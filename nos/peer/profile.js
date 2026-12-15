/**
 * PeerProfile：本机用户的公开资料卡片（业务数据层）
 *
 * 与 PeerIdentity 分离：
 * - PeerIdentity 只负责密钥、userId、签名；
 * - PeerProfile 负责 card 字段、签名、持久化、旧数据迁移；
 * - card 依赖 identity.sign，identity 不依赖 card。
 */
import { getStorage } from "../storage/main.js";
import { normalizeAccount } from "./accounts.js";
import { PeerCard } from "./identity/card.js";

export const PROFILE_STORAGE_ID = "nos-peer-profile";
const LEGACY_IDENTITY_STORAGE_ID = "nos-peer-identity";
const PROFILE_PREFIX = "profile:";
const LEGACY_IDENTITY_PREFIX = "identity:";

const profileKey = (account) => `${PROFILE_PREFIX}${account}`;
const legacyIdentityKey = (account) => `${LEGACY_IDENTITY_PREFIX}${account}`;
const canSign = (identity) =>
  identity?.hasPrivateKey === true
  || (identity?.hasPrivateKey === undefined && typeof identity?.sign === "function");

export class PeerProfile {
  #identity;
  #account;
  #card;
  #storage;

  constructor(identity, { card = null, account = null, storage = null } = {}) {
    if (!identity?.userId || typeof identity.sign !== "function") {
      throw new TypeError("PeerProfile requires a PeerIdentity");
    }
    this.#identity = identity;
    this.#account = normalizeAccount(account ?? identity.account);
    // 存储延迟到真正 save/load 时再打开：PeerUser.fromIdentity / Core 测试
    // 可以只构造 profile，不触碰 IndexedDB。
    this.#storage = storage ?? null;
    this.#card = PeerCard.from(
      card || PeerCard.createDefault(this.#account, identity.userId),
    ).bindIdentity(identity);
  }

  get identity() {
    return this.#identity;
  }

  get account() {
    return this.#account;
  }

  get card() {
    return this.#card;
  }

  /** 校验当前卡片；有私钥时补齐签名。 */
  async ensureValid() {
    this.#card.bindIdentity(this.#identity);
    if (!(await PeerCard.verify(this.#card)) && canSign(this.#identity)) {
      await this.#card.sign(this.#identity);
    }
    return this.#card;
  }

  /** 更新并签名、持久化；没有私钥不能修改公开资料。 */
  async update(patch = {}) {
    if (!canSign(this.#identity)) {
      throw new Error("PeerProfile.update requires an identity with a private key");
    }
    this.#card.bindIdentity(this.#identity);
    this.#card.update(patch);
    await this.#card.sign(this.#identity);
    await this.save();
    return this.#card;
  }

  /** Core 收到页面传来的卡片：验签，必要时重新签名并持久化。 */
  async setCard(card) {
    const next = PeerCard.from(card).bindIdentity(this.#identity);
    if (!(await PeerCard.verify(next))) {
      if (!canSign(this.#identity)) {
        throw new Error("PeerProfile.setCard requires a valid signed card");
      }
      await next.sign(this.#identity);
    }
    this.#card = next;
    await this.save();
    return this.#card;
  }

  async save() {
    this.#storage ??= getStorage(PROFILE_STORAGE_ID);
    await this.#storage.setItem(profileKey(this.#account), this.#card.toJSON());
  }

  /**
   * 加载本机 profile；优先新存储，其次从旧版 identity 记录迁移卡片。
   */
  static async load(identity, {
    account = null,
    storage = null,
    legacyStorage = undefined,
  } = {}) {
    const name = normalizeAccount(account ?? identity.account);
    const store = storage ?? getStorage(PROFILE_STORAGE_ID);
    const saved = await store.getItem(profileKey(name));

    let card = saved ? PeerCard.from(saved) : null;
    let migrated = false;
    if (!card && legacyStorage !== false) {
      const legacyStore = legacyStorage ?? getStorage(LEGACY_IDENTITY_STORAGE_ID);
      const legacy = await legacyStore.getItem(legacyIdentityKey(name));
      if (legacy?.card) {
        card = PeerCard.from(legacy.card);
        migrated = true;
      }
    }

    const profile = new PeerProfile(identity, { card, account: name, storage: store });
    const wasValid = Boolean(saved) && await PeerCard.verify(profile.card);
    await profile.ensureValid();
    if (!saved || migrated || !wasValid) await profile.save();
    return profile;
  }

  static fromIdentity(identity, options = {}) {
    return new PeerProfile(identity, options);
  }
}
