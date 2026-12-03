/**
 * PeerCredential：可独立验证的凭证 / 授权对象
 *
 * 签名覆盖除 signature 外的全部字段；对象自带 issuerPublicKey，
 * 接收方不需要先拿到发行者卡片即可验证。
 */
import { getHash } from "../util/hash/get-hash.js";
import { verifySignature } from "./identity.js";

const TYPE = "PeerCredential";
const VERSION = 1;

const normalizeOwner = (owner) => owner?.identity ?? owner;

const normalizeScopes = (scopes) => {
  if (!Array.isArray(scopes)) return [];
  return [...new Set(scopes.filter((scope) => typeof scope === "string" && scope))].sort();
};

const canonicalize = (value) => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const payloadOf = (credential) => ({
  type: credential.type,
  version: credential.version,
  issuerId: credential.issuerId,
  issuerPublicKey: credential.issuerPublicKey,
  subjectId: credential.subjectId,
  appId: credential.appId,
  scopes: credential.scopes,
  claims: credential.claims,
  issuedAt: credential.issuedAt,
  expiresAt: credential.expiresAt,
});

export class PeerCredential {
  /**
   * 签发一个授权对象。
   * @param {object} options
   * @param {import("./peer-identity.js").PeerIdentity|object} options.issuer
   * @param {string} options.subjectId 被授权用户
   * @param {string} [options.appId]
   * @param {string[]} [options.scopes] 例如 ["blog:write", "badge:gold"]
   * @param {object} [options.claims] 任意附加标记
   * @param {number|Date} [options.expiresAt]
   */
  static async issue({
    issuer,
    subjectId,
    appId = "",
    scopes = [],
    claims = {},
    issuedAt = Date.now(),
    expiresAt = null,
  } = {}) {
    const owner = normalizeOwner(issuer);
    const issuerId = owner?.id ?? owner?.userId;
    if (!issuerId || !owner?.publicKey || typeof owner.sign !== "function") {
      throw new TypeError("PeerCredential.issue requires a signing identity");
    }
    if (typeof subjectId !== "string" || !subjectId) {
      throw new TypeError("PeerCredential.issue requires subjectId");
    }
    if (expiresAt instanceof Date) expiresAt = expiresAt.getTime();
    if (expiresAt !== null && !Number.isFinite(expiresAt)) {
      throw new TypeError("expiresAt must be a timestamp or Date");
    }

    const credential = {
      type: TYPE,
      version: VERSION,
      issuerId,
      issuerPublicKey: owner.publicKey,
      subjectId,
      appId: typeof appId === "string" ? appId : "",
      scopes: normalizeScopes(scopes),
      claims: claims && typeof claims === "object" ? claims : {},
      issuedAt: issuedAt instanceof Date ? issuedAt.getTime() : Number(issuedAt),
      expiresAt,
    };
    credential.signature = await owner.sign(canonicalize(payloadOf(credential)));
    return credential;
  }

  /**
   * 独立验证 credential。对象内已带 issuerPublicKey，不需要外部公钥。
   * @param {object} credential
   * @param {object} [options]
   * @param {string} [options.subjectId] 要求被授权者匹配
   * @param {string} [options.appId] 要求应用匹配
   * @param {string|string[]} [options.scopes] 要求包含的 scope
   * @param {number} [options.now] 测试用当前时间
   */
  static async verify(credential, options = {}) {
    if (!credential || credential.type !== TYPE || credential.version !== VERSION) return false;
    if (!credential.issuerId || !credential.issuerPublicKey || !credential.signature) return false;
    if (!credential.subjectId || !Array.isArray(credential.scopes)) return false;

    if ((await getHash(credential.issuerPublicKey)) !== credential.issuerId) return false;
    const valid = await verifySignature(
      credential.issuerPublicKey,
      canonicalize(payloadOf(credential)),
      credential.signature,
    );
    if (!valid) return false;

    const now = options.now ?? Date.now();
    if (credential.expiresAt !== null && credential.expiresAt < now) return false;
    if (options.subjectId && credential.subjectId !== options.subjectId) return false;
    if (options.appId !== undefined && credential.appId !== options.appId) return false;

    const required = options.scopes
      ? (Array.isArray(options.scopes) ? options.scopes : [options.scopes])
      : [];
    if (required.some((scope) => !credential.scopes.includes(scope))) return false;
    return true;
  }

  static hasScope(credential, scope) {
    return Array.isArray(credential?.scopes) && credential.scopes.includes(scope);
  }
}
