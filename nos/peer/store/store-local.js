/**
 * Store 本地数据层（作者侧签名记录）
 *
 * 作者把记录写入本地 nos/storage 并签名；记录是自包含的
 * （appId/collection/id/authorId/publicKey/createdAt/updatedAt/version/
 * payload/signature），不依赖实时连接长期存在。
 *
 * 本地存储布局（nos/storage 的 nos-peer-store 空间）：
 *   record:{appId}:{collection}:{id}             记录本体
 *   order:{appId}:{collection}:{invTime}:{id}    存活记录顺序索引（无值）
 *   del:{appId}:{collection}:{invTime}:{id}      tombstone 顺序索引
 *   order-ready                                  索引就绪标记（缺失时按旧数据重建）
 *
 * 排序与游标采用统一的全序：updatedAt DESC → id DESC → authorId ASC。
 * 游标携带 { updatedAt, id, authorId? }；跨作者分页时 authorId 参与
 * 游标比较，避免两个作者在同一毫秒写入同 id 记录时分页丢记录。
 */
import { getStorage } from "../../storage/main.js";
import { getHash } from "../../util/hash/get-hash.js";
import { verifySignature } from "../identity/identity.js";

export const STORAGE_ID = "nos-peer-store";
const KEY_PREFIX = "record:";
const ORDER_PREFIX = "order:";
const DEL_PREFIX = "del:";
const LOCAL_READY_PREFIX = "order-ready:";
const LOCAL_READY = (appId, collection) => `${LOCAL_READY_PREFIX}${appId}:${collection}`;

/** 单条 Store 响应允许的最大 JSON 字节数（小于 PeerSession 1MB 的帧上限）。 */
export const MAX_STORE_RESPONSE_BYTES = 512 * 1024;

// 13 位时间戳 + 取反，保证字典序 = updatedAt 倒序。
const MAX_TIME = 9_999_999_999_999;

export const parseTime = (value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export const recordTime = (record) => parseTime(record?.updatedAt);

/** 记录版本：新记录从 1 递增；没有 version 的历史记录视为 0。 */
export const versionOf = (record) =>
  Number.isInteger(record?.version) && record.version > 0 ? record.version : 0;

/** updatedAt 允许超前本地时钟的最大值（容忍作者设备时钟偏差）。 */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * updatedAt 必须是可解析时间，且不能比本地时钟超前太多。
 * 非法或远未来的时间会让排序和游标分页失去意义，必须在上游丢弃。
 */
export const isValidRecordTime = (record, now = Date.now()) => {
  const time = recordTime(record);
  return time !== null && time <= now + MAX_FUTURE_SKEW_MS;
};

/**
 * 新鲜度比较：版本优先，其次 updatedAt。
 * 返回正数表示 a 比 b 新，返回 0 表示无法区分（用于同一批记录的合并去重）。
 */
export const compareFreshness = (a, b) => {
  const versionDiff = versionOf(a) - versionOf(b);
  if (versionDiff !== 0) return versionDiff;
  const timeA = recordTime(a);
  const timeB = recordTime(b);
  if (timeA === timeB) return 0;
  return (timeA ?? Number.NEGATIVE_INFINITY) - (timeB ?? Number.NEGATIVE_INFINITY);
};

/**
 * 列表全序：updatedAt DESC → id DESC → authorId ASC。
 * 时间非法的记录排到最后且不抛错。排序、顺序索引与游标比较共用这一顺序。
 */
export const compareRecords = (a, b) => {
  const timeA = recordTime(a);
  const timeB = recordTime(b);
  if (timeA !== null && timeB !== null) {
    if (timeA !== timeB) return timeB - timeA;
  } else if (timeA === null && timeB !== null) {
    return 1;
  } else if (timeA !== null && timeB === null) {
    return -1;
  }
  const idA = String(a.id);
  const idB = String(b.id);
  if (idA !== idB) return idA < idB ? 1 : -1;
  const authorA = String(a.authorId ?? "");
  const authorB = String(b.authorId ?? "");
  return authorA < authorB ? -1 : authorA > authorB ? 1 : 0;
};

/** 签名覆盖的字段。新记录带 version；tombstone 带 deleted 标记。 */
export const recordPayload = (record) => {
  const payload = {
    appId: record.appId,
    collection: record.collection,
    id: record.id,
    authorId: record.authorId,
    publicKey: record.publicKey,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    payload: record.payload,
  };
  if (versionOf(record) > 0) payload.version = record.version;
  if (record.deleted) payload.deleted = true;
  return JSON.stringify(payload);
};

export async function verifyRecord(record) {
  if (!record || !record.publicKey || !record.signature) return false;
  try {
    if ((await getHash(record.publicKey)) !== record.authorId) return false;
    return await verifySignature(record.publicKey, recordPayload(record), record.signature);
  } catch {
    // 恶意/损坏的 base64、公钥或签名不能中断整批查询
    return false;
  }
}

/* -------------------------------- 游标与排序 ------------------------------- */

export const cursorOf = (record) => ({
  updatedAt: record.updatedAt,
  id: record.id,
  ...(record.authorId ? { authorId: record.authorId } : {}),
});

export const sameCursor = (a, b) =>
  Boolean(a) && Boolean(b)
  && a.updatedAt === b.updatedAt
  && String(a.id) === String(b.id)
  && String(a.authorId ?? "") === String(b.authorId ?? "");

/**
 * 记录是否排在游标之后（更晚）。全序与 compareRecords 一致。
 * 游标缺 authorId 时（作者侧单作者分页）不比较作者。
 */
export const isAfterCursor = (record, cursor) => {
  if (!cursor) return true;
  const time = recordTime(record);
  const cursorTime = parseTime(cursor.updatedAt);
  if (time === null) return false;
  if (cursorTime === null) return true;
  if (time !== cursorTime) return time < cursorTime;

  const id = String(record.id);
  const cursorId = String(cursor.id);
  if (id !== cursorId) return id < cursorId;

  if (cursor.authorId == null) return false;
  const author = String(record.authorId ?? "");
  const cursorAuthor = String(cursor.authorId);
  return author > cursorAuthor;
};

const encodeTime = (time) =>
  String(Math.max(0, Math.min(MAX_TIME, MAX_TIME - time))).padStart(13, "0");

const decodeTime = (text) => MAX_TIME - Number(text);

const keyFor = (appId, collection, id) =>
  `${KEY_PREFIX}${appId}:${collection}:${id}`;

const orderKeyFor = (appId, collection, record) => {
  const time = recordTime(record);
  if (time === null) return null;
  const prefix = record.deleted ? DEL_PREFIX : ORDER_PREFIX;
  return `${prefix}${appId}:${collection}:${encodeTime(time)}:${record.id}`;
};

/** 解析顺序索引 key 中前缀之后的部分：{invTime}:{id}。 */
const parseOrderRest = (rest) => {
  if (rest[13] !== ":") return null;
  const timeText = rest.slice(0, 13);
  if (!/^\d{13}$/.test(timeText)) return null;
  const time = decodeTime(timeText);
  const id = rest.slice(14);
  return id ? { time, id } : null;
};

const compareOrderEntries = (a, b) => {
  if (a.time !== b.time) return b.time - a.time;
  const idA = String(a.id);
  const idB = String(b.id);
  if (idA !== idB) return idA < idB ? 1 : -1;
  return String(a.authorId ?? "").localeCompare(String(b.authorId ?? ""));
};

const collectEntriesForPrefix = async ({
  storage,
  prefix,
  deleted,
  since,
  cursor,
  cursorTime,
  entries,
}) => {
  // keys({ start }) 走键游标；前缀段是连续的，遇到第一个不匹配的键即可停。
  for await (const key of storage.keys({ start: prefix })) {
    if (!key.startsWith(prefix)) break;
    const parsed = parseOrderRest(key.slice(prefix.length));
    if (!parsed) continue;
    if (Number.isFinite(since) && parsed.time <= since) continue;
    if (cursorTime !== null && !isAfterCursor({ id: parsed.id, authorId: parsed.authorId, updatedAt: new Date(parsed.time).toISOString() }, cursor)) {
      continue;
    }
    entries.push({ ...parsed, deleted });
  }
};

const collectOrderEntries = async ({
  storage,
  appId,
  collection,
  includeDeleted = false,
  since = 0,
  cursor = null,
}) => {
  const livePrefix = `${ORDER_PREFIX}${appId}:${collection}:`;
  const deletedPrefix = `${DEL_PREFIX}${appId}:${collection}:`;
  const cursorTime = cursor ? parseTime(cursor.updatedAt) : null;
  const entries = [];

  await collectEntriesForPrefix({
    storage,
    prefix: livePrefix,
    deleted: false,
    since,
    cursor,
    cursorTime,
    entries,
  });
  if (includeDeleted) {
    await collectEntriesForPrefix({
      storage,
      prefix: deletedPrefix,
      deleted: true,
      since,
      cursor,
      cursorTime,
      entries,
    });
  }

  entries.sort(compareOrderEntries);
  return entries;
};

export const normalizeAuthorIds = (from) => {
  const list = Array.isArray(from) ? from : from ? [from] : [];
  return new Set(
    list
      .map((item) => (typeof item === "string" ? item : item?.id))
      .filter(Boolean),
  );
};

export const normalizeLimit = (limit, fallback = 20, max = 200) => {
  const value = Number.isInteger(limit) ? limit : fallback;
  return Math.min(Math.max(value, 1), max);
};

export const recordMatches = (
  record,
  { appId, collection, since, cursor, includeDeleted = false },
) => {
  if (!record || record.appId !== appId || record.collection !== collection) {
    return false;
  }
  if (!isValidRecordTime(record)) return false;
  if (!includeDeleted && record.deleted) return false;
  if (!isAfterCursor(record, cursor)) return false;
  if (Number.isFinite(since) && recordTime(record) <= since) {
    return false;
  }
  return true;
};

/** 旧数据没有顺序索引；首次访问时按记录重建一次。 */
const ensureLocalOrder = async (storage, appId, collection) => {
  if (await storage.getItem(LOCAL_READY(appId, collection))) return;
  const prefix = `${KEY_PREFIX}${appId}:${collection}:`;
  for await (const key of storage.keys({ start: prefix })) {
    if (!key.startsWith(prefix)) break;
    const record = await storage.getItem(key);
    const orderKey = orderKeyFor(appId, collection, record);
    if (orderKey) await storage.setItem(orderKey, 1);
  }
  await storage.setItem(LOCAL_READY(appId, collection), 1);
};

/* -------------------------------- 作者侧记录 ------------------------------- */

export class StoreCollection {
  #service;
  #name;

  get #storage() {
    return this.#service.storage;
  }

  constructor(service, name) {
    this.#service = service;
    this.#name = name;
  }

  get name() {
    return this.#name;
  }

  async #loadRaw(id) {
    return this.#storage.getItem(
      keyFor(this.#service.appId, this.#name, id),
    );
  }

  async #load(id) {
    const record = await this.#loadRaw(id);
    // 同一个浏览器 store 可能被多个身份共用；本地记录必须属于当前身份。
    const owner = this.#service.authorId;
    if (record && owner && record.authorId !== owner) return null;
    return record;
  }

  async getLocal(id) {
    return this.#load(id);
  }

  async put(payload, { id = crypto.randomUUID() } = {}) {
    const identity = this.#service.identity;
    if (!identity?.hasPrivateKey) {
      throw new Error("Store writes require an identity with a private key");
    }
    if (typeof id !== "string" || !id) {
      throw new TypeError("record id must be a non-empty string");
    }

    const raw = await this.#loadRaw(id);
    if (raw && raw.authorId !== identity.id) {
      throw new Error(`record id belongs to another author: ${id}`);
    }
    await ensureLocalOrder(this.#storage, this.#service.appId, this.#name);

    const now = new Date().toISOString();
    const record = {
      appId: this.#service.appId,
      collection: this.#name,
      id,
      authorId: identity.id,
      publicKey: identity.publicKey,
      createdAt: raw?.createdAt || now,
      updatedAt: now,
      version: versionOf(raw) + 1,
      payload,
    };
    record.signature = await identity.sign(recordPayload(record));

    const oldOrderKey = raw ? orderKeyFor(this.#service.appId, this.#name, raw) : null;
    if (oldOrderKey) await this.#storage.removeItem(oldOrderKey);

    await this.#storage.setItem(
      keyFor(this.#service.appId, this.#name, id),
      record,
    );
    const orderKey = orderKeyFor(this.#service.appId, this.#name, record);
    if (orderKey) await this.#storage.setItem(orderKey, 1);
    return record;
  }

  async delete(id) {
    const identity = this.#service.identity;
    if (!identity?.hasPrivateKey) {
      throw new Error("Store deletes require an identity with a private key");
    }
    const current = await this.#loadRaw(id);
    if (!current) throw new Error(`record not found: ${id}`);
    if (current.authorId !== identity.id) {
      throw new Error(`record id belongs to another author: ${id}`);
    }
    if (current.deleted) return current;
    await ensureLocalOrder(this.#storage, this.#service.appId, this.#name);

    const record = {
      ...current,
      updatedAt: new Date().toISOString(),
      payload: null,
      deleted: true,
      version: versionOf(current) + 1,
    };
    record.signature = await identity.sign(recordPayload(record));

    const oldOrderKey = orderKeyFor(this.#service.appId, this.#name, current);
    if (oldOrderKey) await this.#storage.removeItem(oldOrderKey);

    await this.#storage.setItem(
      keyFor(this.#service.appId, this.#name, id),
      record,
    );
    const orderKey = orderKeyFor(this.#service.appId, this.#name, record);
    if (orderKey) await this.#storage.setItem(orderKey, 1);
    return record;
  }

  async listLocal({
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
  } = {}) {
    const appId = this.#service.appId;
    const collection = this.#name;
    await ensureLocalOrder(this.#storage, appId, collection);

    const owner = this.#service.authorId;
    const pageSize = normalizeLimit(limit);
    const entries = await collectOrderEntries({
      storage: this.#storage,
      appId,
      collection,
      since,
      cursor,
      includeDeleted,
    });

    const records = [];
    for (const entry of entries) {
      if (records.length >= pageSize) break;
      const record = await this.#storage.getItem(keyFor(appId, collection, entry.id));
      if (!record) continue;
      if (owner && record.authorId !== owner) continue;
      if (!recordMatches(record, {
        appId,
        collection,
        since,
        cursor,
        includeDeleted,
      })) continue;
      records.push(record);
    }
    return records;
  }

  /**
   * 清理本地 tombstone（作者侧删除日志）。
   * 默认保留 90 天且不自动执行；删得太早会让还没同步过删除的读者"复活"旧记录。
   */
  async pruneTombstones({
    olderThanMs = 90 * 24 * 60 * 60 * 1000,
    now = Date.now(),
  } = {}) {
    const appId = this.#service.appId;
    const collection = this.#name;
    const owner = this.#service.authorId;
    await ensureLocalOrder(this.#storage, appId, collection);

    const prefix = `${DEL_PREFIX}${appId}:${collection}:`;
    let removed = 0;
    for await (const key of this.#storage.keys({ start: prefix })) {
      if (!key.startsWith(prefix)) break;
      const entry = parseOrderRest(key.slice(prefix.length));
      if (!entry) continue;
      if (entry.time >= now - olderThanMs) continue;

      const recordKey = keyFor(appId, collection, entry.id);
      const record = await this.#storage.getItem(recordKey);
      if (!record) {
        await this.#storage.removeItem(key);
        continue;
      }
      if (owner && record.authorId !== owner) continue;
      await this.#storage.removeItem(recordKey);
      await this.#storage.removeItem(key);
      if (record.deleted) removed++;
    }
    return { removed };
  }
}

/** 面向存储后端的轻量 service 视图：页面 ServiceStore 与 Worker 侧 Responder 共用。 */
export class StorageService {
  #appId;
  #identity;
  #storage;
  #collections = new Map();

  constructor(appId, { identity = null, storage = null } = {}) {
    this.#appId = appId;
    this.#identity = identity;
    this.#storage = storage || getStorage(STORAGE_ID);
  }

  get appId() {
    return this.#appId;
  }

  get identity() {
    return this.#identity;
  }

  get authorId() {
    return this.#identity?.id ?? this.#identity?.userId ?? null;
  }

  get storage() {
    return this.#storage;
  }

  collection(name) {
    let collection = this.#collections.get(name);
    if (!collection) {
      collection = new StoreCollection(this, name);
      this.#collections.set(name, collection);
    }
    return collection;
  }
}
