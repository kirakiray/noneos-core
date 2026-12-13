/**
 * 通过已认证的 Relay 连接查询远端用户公钥（Stage 5）。
 *
 * 文本控制帧：
 *   client -> { type:"lookup", requestId, userId }
 *   server -> { type:"pubkey", requestId, userId, publicKey }
 *           | { type:"pubkey-error", requestId, userId, message }
 */
import { getHash } from "../util/hash/get-hash.js";

let requestSeq = 0;

export const lookupPublicKey = ({ transport, userId, timeout = 5000 } = {}) => {
  if (!transport || !userId) {
    return Promise.reject(new TypeError("lookupPublicKey requires transport and userId"));
  }
  const bindText = transport.onText
    ? (handler) => transport.onText(handler)
    : (handler) => transport.onMessage(handler);

  const requestId = `pk_${Date.now().toString(36)}_${++requestSeq}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, publicKey) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unbind?.();
      if (error) reject(error);
      else resolve(publicKey);
    };

    const timer = setTimeout(() => finish(new Error("public key lookup timeout")), timeout);
    const unbind = bindText(async (data) => {
      if (typeof data !== "string") return;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message.requestId !== requestId) return;
      if (message.type === "pubkey" && message.publicKey) {
        // userId 是公钥哈希，公钥必须自证；中继无法在不知道碰撞的情况下替换。
        try {
          if ((await getHash(message.publicKey)) !== userId) {
            finish(new Error("public key does not match userId"));
            return;
          }
        } catch (err) {
          finish(err);
          return;
        }
        finish(null, message.publicKey);
      } else if (message.type === "pubkey-error") {
        finish(new Error(message.message || "public key not found"));
      }
    });

    transport
      .send(JSON.stringify({ type: "lookup", requestId, userId }))
      .catch((err) => finish(err));
  });
};
