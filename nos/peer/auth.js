/**
 * 连接认证：签名服务端 challenge，ready 后才建立 mux。
 *
 * 安全说明（签名域分离）：客户端签的是 `AUTH_DOMAIN + "|" + challenge`，
 * 而不是 challenge 原文。挑战串完全由服务端选取，如果没有固定前缀，
 * 恶意中继可以让客户端对任意字符串（例如一条伪造的 Store 记录载荷、
 * 卡片载荷）产生长期身份私钥的合法签名，从而冒充该用户伪造数据。
 * 固定前缀保证 auth 签名永远无法复用为其他协议的签名
 * （其他协议载荷都以 JSON "{" 开头，前缀串不可能与之相等）。
 * 服务端 verify_auth 必须对同样的拼接串验签（见 server/relay/src/auth.rs）。
 */
export const AUTH_DOMAIN = "noneos-peer-auth-v1";

export const authMessage = (challenge) => `${AUTH_DOMAIN}|${challenge}`;

export const authenticateTransport = async ({
  transport,
  identity,
  timeout = 10000,
} = {}) => {
  if (!transport || !identity) {
    throw new TypeError("authenticateTransport requires transport and identity");
  }

  if (typeof identity.sign !== "function") {
    throw new TypeError("identity.sign must be a function");
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error("auth timeout")), timeout);
    const bindText = transport.onText
      ? (handler) => transport.onText(handler)
      : (handler) => transport.onMessage(handler);
    const unbindMessage = bindText(async (data) => {
      if (settled || typeof data !== "string") return;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }

      if (message.type === "challenge") {
        try {
          const signature = await identity.sign(authMessage(message.challenge));
          transport.send(
            JSON.stringify({
              type: "auth",
              userId: identity.userId,
              publicKey: identity.publicKey,
              signature,
            }),
          );
        } catch (err) {
          finish(err);
        }
        return;
      }

      if (message.type === "ready") {
        finish(null);
      } else if (message.type === "auth-error" || message.type === "error") {
        finish(new Error(message.message || "authentication failed"));
      }
    });

    const unbindClose = transport.onClose?.(() => {
      finish(new Error("transport closed during auth"));
    });

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unbindMessage?.();
      unbindClose?.();
      if (error) reject(error);
      else resolve(transport);
    };
  });
};
