/**
 * 身份持久化（Stage 5）
 *
 * 身份与私钥保存在 nos/storage 的独立空间；SharedWorker 首次启动时
 * 读取或生成，标签页不需要接触私钥。
 *
 * 同一域名下按账号名保存多个身份：
 *   ensureIdentity()        -> default
 *   ensureIdentity("work")  -> work
 *
 * 旧版本的单一 "identity" 键会自动迁移到默认账号。
 */
import { getStorage } from "../storage/main.js";
import { DEFAULT_ACCOUNT, normalizeAccount } from "./accounts.js";
import { PeerCard } from "./card.js";
import {
  createIdentity,
  identityFromKeys,
  identityToJSON,
} from "./identity.js";

const STORAGE_ID = "nos-peer-identity";
const ACCOUNT_PREFIX = "identity:";
const LEGACY_IDENTITY_KEY = "identity";
const store = getStorage(STORAGE_ID);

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

export const loadIdentity = async (account = DEFAULT_ACCOUNT) => {
  const name = normalizeAccount(account);
  const key = keyFor(name);

  let saved = await store.getItem(key);
  if (!saved && name === DEFAULT_ACCOUNT) {
    // 兼容旧版本：唯一的 "identity" 键就是默认用户。
    saved = await store.getItem(LEGACY_IDENTITY_KEY);
    if (saved) {
      await store.setItem(key, saved);
      await store.removeItem(LEGACY_IDENTITY_KEY);
    }
  }

  if (!saved?.publicKey || !saved?.privateKey) return null;
  const identity = await identityFromKeys(saved);
  identity.card = PeerCard.from(saved.card);
  await ensureSignedCard(identity);
  if (identity.card.name === "未命名用户" || !identity.card.name) {
    identity.card.name = PeerCard.displayName(name, identity.userId);
    await ensureSignedCard(identity);
    await store.setItem(key, serializeIdentity(identity));
  }
  return identity;
};

export const ensureIdentity = async (account = DEFAULT_ACCOUNT) => {
  const name = normalizeAccount(account);
  const existing = await loadIdentity(name);
  if (existing) return existing;

  const identity = await createIdentity();
  identity.card = PeerCard.createDefault(name, identity.userId);
  await ensureSignedCard(identity);
  await store.setItem(keyFor(name), serializeIdentity(identity));
  return identity;
};

export const saveIdentity = async (identity, account = DEFAULT_ACCOUNT) => {
  const name = normalizeAccount(account);
  if (typeof identity.sign === "function") await ensureSignedCard(identity);
  await store.setItem(keyFor(name), serializeIdentity(identity));
};

export const clearIdentity = async (account = DEFAULT_ACCOUNT) => {
  const name = normalizeAccount(account);
  await store.removeItem(keyFor(name));
  if (name === DEFAULT_ACCOUNT) {
    await store.removeItem(LEGACY_IDENTITY_KEY);
  }
};

export { DEFAULT_ACCOUNT };
