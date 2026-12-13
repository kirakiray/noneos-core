/**
 * PeerCard：带公钥与签名的公开资料卡片
 *
 * 卡片自带 userId、publicKey 与 signature，收到卡片的人可以直接验证：
 * 1. userId === SHA-256(publicKey)
 * 2. signature 能由 publicKey 验证通过
 *
 * account 只用于本机定位私钥，不会进入卡片。
 */
import { getHash } from "../../util/hash/get-hash.js";
import { verifySignature } from "./identity.js";

export const PEER_PROFILE_APP_ID = "noneos-profile";
export const PEER_PROFILE_COLLECTION = "cards";

const MAX_NAME = 80;
const MAX_BIO = 500;
const MAX_AVATAR = 200_000;

const toString = (value, max) =>
  typeof value === "string" ? value.slice(0, max) : "";

export class PeerCard {
  constructor({
    userId,
    publicKey,
    name,
    bio,
    avatar,
    updatedAt,
    signature,
  } = {}) {
    this.userId = typeof userId === "string" ? userId : "";
    this.publicKey = typeof publicKey === "string" ? publicKey : "";
    this.name = toString(name, MAX_NAME);
    this.bio = toString(bio, MAX_BIO);
    this.avatar = toString(avatar, MAX_AVATAR);
    this.updatedAt = typeof updatedAt === "string" ? updatedAt : null;
    this.signature = typeof signature === "string" ? signature : null;
  }

  static from(value) {
    if (value instanceof PeerCard) return value;
    return new PeerCard(value || {});
  }

  static displayName(account = "default", userId = "") {
    const base = account === "default" ? "探索者" : account;
    const suffix = userId ? ` ${userId.slice(0, 4).toUpperCase()}` : "";
    return `${base}${suffix}`;
  }

  static createDefault(account = "default", userId = "") {
    return new PeerCard({
      name: userId
        ? PeerCard.displayName(account, userId)
        : account === "default" ? "未命名用户" : account,
      updatedAt: null,
    });
  }

  /** 收到卡片后可直接用卡片自带的 publicKey 验证。 */
  static async verify(value) {
    const card = PeerCard.from(value);
    if (!card.userId || !card.publicKey || !card.signature) return false;
    try {
      if ((await PeerCard.userIdFromPublicKey(card.publicKey)) !== card.userId) {
        return false;
      }
      return await verifySignature(card.publicKey, card.signingPayload, card.signature);
    } catch {
      return false;
    }
  }

  /** 从卡片或公钥获取 userId：PeerCard.userId(card) / PeerCard.userId(publicKey)。 */
  static async userId(value) {
    const publicKey =
      typeof value === "string" ? value : value?.publicKey;
    if (!publicKey) throw new TypeError("userId requires a publicKey");
    return getHash(publicKey);
  }

  static userIdFromPublicKey(publicKey) {
    return PeerCard.userId(publicKey);
  }

  /** 实例方法，等价于 PeerCard.verify(card)。 */
  verify() {
    return PeerCard.verify(this);
  }

  get signingPayload() {
    return JSON.stringify({
      userId: this.userId,
      publicKey: this.publicKey,
      name: this.name,
      bio: this.bio,
      avatar: this.avatar,
      updatedAt: this.updatedAt,
    });
  }

  async resolveUserId() {
    this.userId = await PeerCard.userId(this);
    return this.userId;
  }

  bindIdentity({ userId, publicKey } = {}) {
    if (this.userId !== userId || this.publicKey !== publicKey) {
      this.userId = userId || "";
      this.publicKey = publicKey || "";
      this.signature = null;
    }
    return this;
  }

  async sign(identity) {
    if (!identity?.sign) throw new TypeError("card.sign requires an identity");
    this.userId = identity.userId;
    this.publicKey = identity.publicKey;
    this.signature = await identity.sign(this.signingPayload);
    return this;
  }

  update(patch = {}) {
    if (Object.hasOwn(patch, "name")) this.name = toString(patch.name, MAX_NAME);
    if (Object.hasOwn(patch, "bio")) this.bio = toString(patch.bio, MAX_BIO);
    if (Object.hasOwn(patch, "avatar")) {
      this.avatar = toString(patch.avatar, MAX_AVATAR);
    }
    this.updatedAt = new Date().toISOString();
    this.signature = null;
    return this;
  }

  toJSON() {
    return {
      userId: this.userId,
      publicKey: this.publicKey,
      name: this.name,
      bio: this.bio,
      avatar: this.avatar,
      updatedAt: this.updatedAt,
      signature: this.signature,
    };
  }
}
