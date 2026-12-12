/**
 * Peer 身份账号名
 *
 * 同一域名下可以保存多个用户；默认账号名为 "default"。
 */
export const DEFAULT_ACCOUNT = "default";

const MAX_ACCOUNT_LENGTH = 64;

export const normalizeAccount = (account) => {
  if (account === undefined || account === null) return DEFAULT_ACCOUNT;
  if (typeof account !== "string") {
    throw new TypeError("account name must be a string");
  }
  const name = account.trim();
  if (!name) return DEFAULT_ACCOUNT;
  if (name.length > MAX_ACCOUNT_LENGTH) {
    throw new RangeError(`account name is limited to ${MAX_ACCOUNT_LENGTH} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new TypeError("account name contains control characters");
  }
  return name;
};


/** 跨标签共享的 SharedWorker 名：同一账号 + 同一 Relay 必然同名。 */
export const relayWorkerName = (account, relay) => {
  const name = normalizeAccount(account);
  const target = typeof relay === "string" ? relay : "";
  let hash = 0x811c9dc5;
  for (let i = 0; i < target.length; i++) {
    hash ^= target.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `noneos-peer-${name}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
};
