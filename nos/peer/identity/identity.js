/**
 * Peer 身份：密钥、userId、账号持久化与公开卡片（合并文件）
 *
 * - ECDSA P-256（WebCrypto），userId = SHA-256(publicKey base64) 的 hex
 * - 身份与私钥保存在 nos/storage 的独立空间（nos-peer-identity）；
 *   同一域名下按账号名保存多个身份：ensureIdentity("work") 等
 * - PeerIdentity 是上层领域对象：封装签名、卡片与账号语义，不持有连接
 *
 * 已知取舍：私钥以可导出 JWK 字符串保存，页面内存中可见。这与整个
 * nos 的 origin 信任模型一致；升级为 non-extractable CryptoKey（可结构化
 * 克隆进 Worker 且不可导出）在路线图中，见 README。
 */
import { generateKeyPair, createSigner, createVerifier } from "../../crypto/crypto-ecdsa.js";
import { getHash } from "../../util/hash/get-hash.js";
import { getStorage } from "../../storage/main.js";
import { normalizeAccount } from "../accounts.js";
import { PeerCard } from "./card.js";

const toBase64 = (buffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)));

const fromBase64 = (value) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

export const createIdentity = async () => {
  const pair = await generateKeyPair();
  return identityFromKeys(pair);
};

export const identityFromKeys = async ({ publicKey, privateKey }) => {
  if (!publicKey || !privateKey) {
    throw new TypeError("identity requires publicKey and privateKey");
  }
  const userId = await getHash(publicKey);
  let signerPromise = null;

  const identity = {
    userId,
    publicKey,
    privateKey,
    async sign(message) {
      signerPromise ??= createSigner(privateKey);
      const signer = await signerPromise;
      const signature = await signer(String(message));
      return toBase64(signature);
    },
  };
  return identity;
};

export const verifySignature = async (publicKey, message, signatureBase64) => {
  const verify = await createVerifier(publicKey);
  return verify(String(message), fromBase64(signatureBase64).buffer);
};

export const identityToJSON = (identity) => ({
  userId: identity.userId,
  publicKey: identity.publicKey,
  privateKey: identity.privateKey,
});

/* ---------------------------------- 持久化 --------------------------------- */

const STORAGE_ID = "nos-peer-identity";
const ACCOUNT_PREFIX = "identity:";
const store = () => getStorage(STORAGE_ID);

const keyFor = (account) => `${ACCOUNT_PREFIX}${account}`;

const serializeIdentity = (identity) => ({
  ...identityToJSON(identity),
  card: identity.card?.toJSON?.() ?? identity.card,
});

const ensureSignedCard = async (identity) => {
  const card = PeerCard.from(identity.card);
  card.bindIdentity(identity);
  if (!(await PeerCard.verify(card))) await card.sign(identity);
  identity.card = card;
  return card;
};

export const loadIdentity = async (account = "default") => {
  const name = normalizeAccount(account);
  const saved = await store().getItem(keyFor(name));
  if (!saved?.publicKey || !saved?.privateKey) return null;
  const identity = await identityFromKeys(saved);
  identity.card = PeerCard.from(saved.card);
  await ensureSignedCard(identity);
  return identity;
};

export const ensureIdentity = async (account = "default") => {
  const name = normalizeAccount(account);
  const existing = await loadIdentity(name);
  if (existing) return existing;

  const identity = await createIdentity();
  identity.card = PeerCard.createDefault(name, identity.userId);
  await ensureSignedCard(identity);
  await store().setItem(keyFor(name), serializeIdentity(identity));
  return identity;
};

export const saveIdentity = async (identity, account = "default") => {
  const name = normalizeAccount(account);
  if (typeof identity.sign === "function") await ensureSignedCard(identity);
  await store().setItem(keyFor(name), serializeIdentity(identity));
};

export const clearIdentity = async (account = "default") => {
  const name = normalizeAccount(account);
  await store().removeItem(keyFor(name));
};

/* --------------------------------- 领域对象 -------------------------------- */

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

  /** 仅有公开身份（例如只读展示、或私钥由 Worker 独占管理的场景）。 */
  static fromPublic({ userId, publicKey, card } = {}, account = "default") {
    return new PeerIdentity({ userId, publicKey, card }, account);
  }

  /**
   * 按账号名从 nos/storage 加载身份；不存在时生成并持久化。
   * 省略账号名时使用 "default"，同一域名下可保存多个账号。
   */
  static async ensure(account = "default") {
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

  /** 私钥仅用于传递给 Worker / 底层签名，不参与业务展示。 */
  get privateKey() {
    return this.#identity.privateKey;
  }

  get hasPrivateKey() {
    return typeof this.#identity.sign === "function";
  }

  get card() {
    return this.#identity.card;
  }

  /** @internal 由 Client / Core 同步卡片时使用 */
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
   * 更新公开卡片。有私钥时写回 nos/storage；
   * Worker 管理的公开身份由 Core 负责持久化。
   */
  async updateCard(patch = {}) {
    this.#identity.card.update(patch);
    if (this.hasPrivateKey) {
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
