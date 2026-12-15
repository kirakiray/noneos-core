/**
 * Peer 身份：密钥、userId、账号持久化与签名
 *
 * - ECDSA P-256（WebCrypto），userId = SHA-256(publicKey base64) 的 hex
 * - 身份与私钥保存在 nos/storage 的独立空间（nos-peer-identity）；
 *   同一域名下按账号名保存多个身份：ensureIdentity("work") 等
 * - PeerIdentity 只封装签名、密钥与账号语义，不持有卡片/资料/连接
 *
 * 已知取舍：私钥以可导出 JWK 字符串保存，页面内存中可见。这与整个
 * nos 的 origin 信任模型一致；升级为 non-extractable CryptoKey（可结构化
 * 克隆进 Worker 且不可导出）在路线图中，见 README。
 */
import { generateKeyPair, createSigner, createVerifier } from "../../crypto/crypto-ecdsa.js";
import { getHash } from "../../util/hash/get-hash.js";
import { getStorage } from "../../storage/main.js";
import { normalizeAccount } from "../accounts.js";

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

const serializeIdentity = (identity) => identityToJSON(identity);

export const loadIdentity = async (account = "default") => {
  const name = normalizeAccount(account);
  const saved = await store().getItem(keyFor(name));
  if (!saved?.publicKey || !saved?.privateKey) return null;
  // 旧版 identity 记录里可能还带 card；卡片迁移由 PeerProfile 负责，
  // Identity 层只读取密钥与账号信息。
  return identityFromKeys(saved);
};

export const ensureIdentity = async (account = "default") => {
  const name = normalizeAccount(account);
  const existing = await loadIdentity(name);
  if (existing) return existing;

  const identity = await createIdentity();
  await store().setItem(keyFor(name), serializeIdentity(identity));
  return identity;
};

export const saveIdentity = async (identity, account = "default") => {
  const name = normalizeAccount(account);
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
    this.#identity = identity;
  }

  static async fromKeys({ publicKey, privateKey } = {}, account = "default") {
    return new PeerIdentity(
      await identityFromKeys({ publicKey, privateKey }),
      account,
    );
  }

  /** 仅有公开身份（例如只读展示、或私钥由 Worker 独占管理的场景）。 */
  static fromPublic({ userId, publicKey } = {}, account = "default") {
    return new PeerIdentity({ userId, publicKey }, account);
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
    return {
      userId: this.userId,
      publicKey: this.publicKey,
    };
  }
}
