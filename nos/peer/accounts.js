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


/** 跨标签共享的 SharedWorker 名：同一账号共用一个 Worker（内部可有多条 Relay）。 */
export const accountWorkerName = (account) => `noneos-peer-${normalizeAccount(account)}`;
