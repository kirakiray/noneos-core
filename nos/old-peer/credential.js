/**
 * PeerCredential：可独立验证的自定义凭证
 *
 * 只负责三件事：
 * 1. 把调用方提供的 data 原样纳入签名
 * 2. 输出自带 issuerPublicKey 和 signature 的对象
 * 3. 验证对象是否被篡改
 *
 * subjectId / 权限 / 过期时间等业务含义全部由应用层解释。
 */
import { getHash } from "../util/hash/get-hash.js";
import { verifySignature } from "./identity.js";

const TYPE = "PeerCredential";
const VERSION = 1;

const normalizeOwner = (owner) => owner?.identity ?? owner;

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
  data: credential.data,
  issuedAt: credential.issuedAt,
});

export class PeerCredential {
  /**
   * 签发凭证。
   *
   * `data` 完全由应用定义，例如：
   * { appId, scopes, badge, expiresAt, relation, devicePublicKey }
   *
   * @param {object} options
   * @param {import("./peer-identity.js").PeerIdentity|object} options.issuer
   * @param {string} [options.subjectId] 可选：凭证描述的主体
   * @param {object} [options.data] 任意可 JSON 序列化的自定义内容
   * @param {number|Date} [options.issuedAt]
   */
  static async issue({
    issuer,
    subjectId = "",
    data = {},
    issuedAt = Date.now(),
  } = {}) {
    const owner = normalizeOwner(issuer);
    const issuerId = owner?.id ?? owner?.userId;
    if (!issuerId || !owner?.publicKey || typeof owner.sign !== "function") {
      throw new TypeError("PeerCredential.issue requires a signing identity");
    }
    if (typeof subjectId !== "string") {
      throw new TypeError("subjectId must be a string");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new TypeError("data must be an object");
    }

    const credential = {
      type: TYPE,
      version: VERSION,
      issuerId,
      issuerPublicKey: owner.publicKey,
      subjectId,
      data,
      issuedAt: issuedAt instanceof Date ? issuedAt.getTime() : Number(issuedAt),
    };
    credential.signature = await owner.sign(canonicalize(payloadOf(credential)));
    return credential;
  }

  /**
   * 只验证对象完整性：公钥归属、签名、是否被篡改。
   * 不解释 data 里的业务字段。
   *
   * @param {object} credential
   * @returns {Promise<boolean>}
   */
  static async verify(credential) {
    if (!credential || credential.type !== TYPE || credential.version !== VERSION) return false;
    if (!credential.issuerId || !credential.issuerPublicKey || !credential.signature) return false;
    if (typeof credential.subjectId !== "string") return false;
    if (!credential.data || typeof credential.data !== "object" || Array.isArray(credential.data)) {
      return false;
    }

    if ((await getHash(credential.issuerPublicKey)) !== credential.issuerId) return false;
    return verifySignature(
      credential.issuerPublicKey,
      canonicalize(payloadOf(credential)),
      credential.signature,
    );
  }
}
