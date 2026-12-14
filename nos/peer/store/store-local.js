/**
 * Store 本地数据层（作者侧记录 + 读者缓存/转发）
 *
 * 作者把记录写入本地 nos/storage 并签名；读者把拉取到的记录缓存到本地。
 * 记录是自包含的（appId/collection/id/authorId/publicKey/createdAt/updatedAt/
 * version/payload/signature），不依赖实时连接长期存在。
 *
 * 本地存储布局（nos/storage 的 nos-peer-store 空间）：
 *   record:{appId}:{collection}:{id}             记录本体
 *   order:{appId}:{collection}:{invTime}:{id}    存活记录顺序索引（无值）
 *   del:{appId}:{collection}:{invTime}:{id}      tombstone 顺序索引
 *   cache:{appId}:{collection}:{authorId}:{id}   读者缓存
 *   corder:... / cdel:...                        缓存顺序索引（含 cachedAt，供 TTL 过滤）
 *   share:{appId}                                缓存转发配置
 *   order-ready / corder-ready                   索引就绪标记（缺失时按旧数据重建）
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
const CACHE_PREFIX = "cache:";
const CACHE_ORDER_PREFIX = "corder:";
const CACHE_DEL_PREFIX = "cdel:";
const LOCAL_READY_PREFIX = "order-ready:";
const CACHE_READY_PREFIX = "corder-ready:";
const SHARE_KEY = (appId) => `share:${appId}`;
const LOCAL_READY = (appId, collection) => `${LOCAL_READY_PREFIX}${appId}:${collection}`;
const CACHE_READY = (appId, collection) => `${CACHE_READY_PREFIX}${appId}:${collection}`;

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
 * 返回正数表示 a 比 b 新，返回 0 表示无法区分（用作去重/防回滚依据）。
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

const cacheKeyFor = (appId, collection, authorId, id) =>
  `${CACHE_PREFIX}${appId}:${collection}:${authorId}:${id}`;

const orderKeyFor = (appId, collection, record) => {
  const time = recordTime(record);
  if (time === null) return null;
  const prefix = record.deleted ? DEL_PREFIX : ORDER_PREFIX;
  return `${prefix}${appId}:${collection}:${encodeTime(time)}:${record.id}`;
};

const cacheOrderKeyFor = (appId, collection, record) => {
  const time = recordTime(record);
  if (time === null) return null;
  const cachedAt = parseTime(record.cachedAt) ?? time;
  const prefix = record.deleted ? CACHE_DEL_PREFIX : CACHE_ORDER_PREFIX;
  return `${prefix}${appId}:${collection}:${encodeTime(time)}:${encodeTime(cachedAt)}:${record.authorId}:${record.id}`;
};

/**
 * 解析顺序索引 key 中前缀之后的部分。
 * 本地：{invTime}:{id}
 * 缓存：{invTime}:{cachedAt}:{authorId}:{id}
 */
const parseOrderRest = (rest, cache) => {
  if (rest[13] !== ":") return null;
  const timeText = rest.slice(0, 13);
  if (!/^\d{13}$/.test(timeText)) return null;
  const time = decodeTime(timeText);
  if (!cache) {
    const id = rest.slice(14);
    return id ? { time, id } : null;
  }
  if (rest[27] !== ":") return null;
  const cachedText = rest.slice(14, 27);
  if (!/^\d{13}$/.test(cachedText)) return null;
  const tail = rest.slice(28);
  const separator = tail.indexOf(":");
  if (separator <= 0) return null;
  return {
    time,
    cachedAt: decodeTime(cachedText),
    authorId: tail.slice(0, separator),
    id: tail.slice(separator + 1),
  };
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
  cache,
  since,
  cursor,
  cursorTime,
  entries,
}) => {
  // keys({ start }) 走键游标；前缀段是连续的，遇到第一个不匹配的键即可停。
  for await (const key of storage.keys({ start: prefix })) {
    if (!key.startsWith(prefix)) break;
    const parsed = parseOrderRest(key.slice(prefix.length), cache);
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
  cache = false,
}) => {
  const livePrefix = `${cache ? CACHE_ORDER_PREFIX : ORDER_PREFIX}${appId}:${collection}:`;
  const deletedPrefix = `${cache ? CACHE_DEL_PREFIX : DEL_PREFIX}${appId}:${collection}:`;
  const cursorTime = cursor ? parseTime(cursor.updatedAt) : null;
  const entries = [];

  await collectEntriesForPrefix({
    storage,
    prefix: livePrefix,
    deleted: false,
    cache,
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
      cache,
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

const ensureCacheOrder = async (storage, appId, collection) => {
  if (await storage.getItem(CACHE_READY(appId, collection))) return;
  const prefix = `${CACHE_PREFIX}${appId}:${collection}:`;
  for await (const key of storage.keys({ start: prefix })) {
    if (!key.startsWith(prefix)) break;
    const record = await storage.getItem(key);
    const orderKey = cacheOrderKeyFor(appId, collection, record);
    if (orderKey) await storage.setItem(orderKey, 1);
  }
  await storage.setItem(CACHE_READY(appId, collection), 1);
};

/** 缓存被清空/删除后顺序索引可能残留；按 collection 重建，不影响其他集合。 */
const resetCacheOrder = async (storage, appId, collection = null) => {
  const scope = (prefix) => (collection ? `${prefix}${appId}:${collection}:` : `${prefix}${appId}:`);
  const stale = [];
  for (const prefix of [
    scope(CACHE_ORDER_PREFIX),
    scope(CACHE_DEL_PREFIX),
    scope(CACHE_READY_PREFIX),
  ]) {
    for await (const key of storage.keys({ start: prefix })) {
      if (!key.startsWith(prefix)) break;
      stale.push(key);
    }
  }
  for (const key of stale) await storage.removeItem(key);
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
      const entry = parseOrderRest(key.slice(prefix.length), false);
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

/* ----------------------------- 读者缓存与转发 ------------------------------ */

export class StoreCache {
  #service;
  #shares = new Map();
  #sharesLoaded = false;

  get #storage() {
    return this.#service.storage;
  }

  constructor(service) {
    this.#service = service;
  }

  get appId() {
    return this.#service.appId;
  }

  async #load(authorId, collection, id) {
    return this.#storage.getItem(cacheKeyFor(this.appId, collection, authorId, id));
  }

  /** 只读版本信息，供查询防回滚使用（不验签，读路径仍会完整校验）。 */
  async _versionOf(authorId, collection, id) {
    return this.#load(authorId, collection, id);
  }

  async remember(records) {
    let updated = 0;
    let skipped = 0;
    for (const record of records) {
      if (
        !record ||
        record.appId !== this.appId ||
        typeof record.collection !== "string" ||
        !record.collection ||
        typeof record.authorId !== "string" ||
        !record.authorId ||
        typeof record.id !== "string" ||
        !record.id ||
        !isValidRecordTime(record)
      ) {
        skipped++;
        continue;
      }
      const key = cacheKeyFor(
        this.appId,
        record.collection,
        record.authorId,
        record.id,
      );
      const existing = await this.#storage.getItem(key);
      if (existing && compareFreshness(record, existing) <= 0) {
        skipped++;
        continue;
      }
      // 同一记录只保留一条顺序索引；先按旧时间删除，再写入新时间。
      const oldOrderKey = existing
        ? cacheOrderKeyFor(this.appId, record.collection, existing)
        : null;
      if (oldOrderKey) await this.#storage.removeItem(oldOrderKey);

      const cached = { ...record, cachedAt: new Date().toISOString() };
      await this.#storage.setItem(key, cached);
      const orderKey = cacheOrderKeyFor(this.appId, record.collection, cached);
      if (orderKey) await this.#storage.setItem(orderKey, 1);
      updated++;
    }
    return { updated, skipped };
  }

  async #loadShares() {
    if (this.#sharesLoaded) return;
    const saved = await this.#storage.getItem(SHARE_KEY(this.appId));
    if (saved && typeof saved === "object") {
      for (const [collection, config] of Object.entries(saved)) {
        if (!config || typeof config !== "object") continue;
        this.#shares.set(collection, {
          authorIds: Array.isArray(config.authorIds) ? config.authorIds : [],
          ttl: Number.isFinite(config.ttl) ? config.ttl : 3600000,
        });
      }
    }
    this.#sharesLoaded = true;
  }

  async #saveShares() {
    const data = {};
    for (const [collection, config] of this.#shares) {
      data[collection] = config;
    }
    await this.#storage.setItem(SHARE_KEY(this.appId), data);
  }

  /** 允许其他用户通过本机获取这些作者的缓存记录。 */
  async share({ from = [], collection, ttl = 60 * 60 * 1000 } = {}) {
    if (typeof collection !== "string" || !collection) {
      throw new TypeError("cache.share requires a collection");
    }
    await this.#loadShares();
    this.#shares.set(collection, {
      authorIds: [...normalizeAuthorIds(from)],
      ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : 0,
    });
    await this.#saveShares();
    return this;
  }

  async unshare({ collection } = {}) {
    await this.#loadShares();
    if (collection) this.#shares.delete(collection);
    else this.#shares.clear();
    await this.#saveShares();
    return this;
  }

  async sharedPage({
    collection,
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
  } = {}) {
    await this.#loadShares();
    const config = this.#shares.get(collection);
    if (!config) return [];

    // TTL 过滤放在索引层完成，过期记录不会占满一页，也不需要循环重查。
    const page = await this.queryPage({
      from: config.authorIds,
      collection,
      since,
      limit,
      cursor,
      includeDeleted,
      freshAfter: config.ttl ? Date.now() - config.ttl : 0,
    });
    return page.records;
  }

  /**
   * 把多个作者的记录同步到本地缓存。
   * 只写入更新的记录；tombstone 也会被缓存。
   */
  async sync({
    from = [],
    authors = null,
    collection,
    since = 0,
    limit = 50,
    timeout = 3000,
    maxPages = 1000,
    maxBytes = 16 * 1024 * 1024,
    cursor: startCursor = null,
    concurrency = 8,
    maxResponseBytes = 4 * 1024 * 1024,
    autoPrune = true,
    maxCacheAgeMs = 30 * 24 * 60 * 60 * 1000,
    maxCacheRecords = 10000,
  } = {}) {
    if (typeof collection !== "string" || !collection) {
      throw new TypeError("cache.sync requires a collection");
    }
    const pageSize = normalizeLimit(limit, 50);
    const maxBytesLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 0;
    const encoder = new TextEncoder();
    let cursor = startCursor;
    let pages = 0;
    let fetched = 0;
    let updated = 0;
    let skipped = 0;
    let bytes = 0;
    let truncated = false;
    const errors = [];

    while (pages < maxPages) {
      const page = await this.#service.queryPage({
        from,
        authors,
        collection,
        since,
        limit: pageSize,
        cursor,
        includeDeleted: true,
        timeout,
        concurrency,
        maxResponseBytes,
      });
      pages++;
      fetched += page.records.length;
      if (Array.isArray(page.errors) && page.errors.length > 0) {
        errors.push(...page.errors);
      }

      const saved = await this.remember(page.records);
      updated += saved.updated;
      skipped += saved.skipped;

      if (!page.nextCursor) break;
      if (sameCursor(cursor, page.nextCursor)) break;
      // 先推进游标再检查预算：截断时 cursor 必须指向"下一页起点"，
      // 下次 sync 才能从这里续传。
      cursor = page.nextCursor;

      // 单次 sync 的总下载预算（估算 JSON 字节）：超预算即停，
      // 返回 cursor 让下次 sync 续传——冷启动大集合不会被一次拉爆。
      bytes += encoder.encode(JSON.stringify(page.records)).byteLength;
      if (maxBytesLimit && bytes >= maxBytesLimit) {
        truncated = true;
        break;
      }
    }

    let removed = 0;
    if (autoPrune) {
      const pruned = await this.prune({
        maxAgeMs: maxCacheAgeMs,
        maxRecords: maxCacheRecords,
        collection,
      });
      removed = pruned.removed;
    }

    return {
      fetched,
      updated,
      skipped,
      pages,
      bytes,
      cursor,
      errors,
      partial: errors.length > 0,
      truncated,
      removed,
    };
  }

  async queryPage({
    from = [],
    authors = null,
    collection,
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
    freshAfter = 0,
  } = {}) {
    if (typeof collection !== "string" || !collection) {
      throw new TypeError("cache.queryPage requires a collection");
    }
    const authorIds = normalizeAuthorIds(authors ?? from);
    const pageSize = normalizeLimit(limit);
    await ensureCacheOrder(this.#storage, this.appId, collection);

    const entries = await collectOrderEntries({
      storage: this.#storage,
      appId: this.appId,
      collection,
      includeDeleted,
      since,
      cursor,
      cache: true,
    });

    const records = [];
    for (const entry of entries) {
      if (records.length >= pageSize) break;
      if (authorIds.size > 0 && !authorIds.has(entry.authorId)) continue;
      if (freshAfter && entry.cachedAt < freshAfter) continue;

      const record = await this.#storage.getItem(
        cacheKeyFor(this.appId, collection, entry.authorId, entry.id),
      );
      if (!record) continue;
      if (!recordMatches(record, {
        appId: this.appId,
        collection,
        since,
        cursor,
        includeDeleted,
      })) continue;
      // 缓存写入不强制验签，但读取时必须验，坏记录永远到不了调用方。
      if (!(await verifyRecord(record))) continue;
      records.push(record);
    }

    return {
      records,
      nextCursor: records.length === pageSize ? cursorOf(records.at(-1)) : null,
    };
  }

  async query(options = {}) {
    const page = await this.queryPage(options);
    return page.records;
  }

  async get(
    authorId,
    collection,
    id,
    { includeDeleted = false } = {},
  ) {
    const record = await this.#load(authorId, collection, id);
    if (!record || !(await verifyRecord(record))) return null;
    if (record.deleted && !includeDeleted) return null;
    return record;
  }

  /**
   * 按年龄和总条数清理读者缓存（包含缓存里的 tombstone）。返回 { removed }。
   */
  async prune({
    maxAgeMs = 30 * 24 * 60 * 60 * 1000,
    maxRecords = 10000,
    now = Date.now(),
    collection,
  } = {}) {
    const prefix = collection
      ? `${CACHE_PREFIX}${this.appId}:${collection}:`
      : `${CACHE_PREFIX}${this.appId}:`;
    const survivors = [];
    let removed = 0;

    for await (const key of this.#storage.keys({ start: prefix })) {
      if (!key.startsWith(prefix)) break;
      const record = await this.#storage.getItem(key);
      if (!record) continue;
      const cachedAt = parseTime(record.cachedAt ?? record.updatedAt);
      const expired = cachedAt === null
        || (Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && cachedAt < now - maxAgeMs);
      if (expired) {
        await this.#storage.removeItem(key);
        const orderKey = cacheOrderKeyFor(this.appId, record.collection, record);
        if (orderKey) await this.#storage.removeItem(orderKey);
        removed++;
        continue;
      }
      survivors.push({ key, record, cachedAt });
    }

    if (Number.isFinite(maxRecords) && maxRecords >= 0 && survivors.length > maxRecords) {
      survivors.sort((a, b) => a.cachedAt - b.cachedAt);
      for (let index = 0; index < survivors.length - maxRecords; index++) {
        const { key, record } = survivors[index];
        await this.#storage.removeItem(key);
        const orderKey = cacheOrderKeyFor(this.appId, record.collection, record);
        if (orderKey) await this.#storage.removeItem(orderKey);
        removed++;
      }
    }

    // 只重建受影响集合的顺序索引；不指定 collection 时才全局重建。
    if (removed > 0) await resetCacheOrder(this.#storage, this.appId, collection ?? null);
    return { removed };
  }

  async clear({ from = [], collection } = {}) {
    const authorIds = normalizeAuthorIds(from);
    const prefix = collection
      ? `${CACHE_PREFIX}${this.appId}:${collection}:`
      : `${CACHE_PREFIX}${this.appId}:`;
    let cleared = 0;
    for await (const key of this.#storage.keys({ start: prefix })) {
      if (!key.startsWith(prefix)) break;
      const record = await this.#storage.getItem(key);
      if (!record) continue;
      if (authorIds.size > 0 && !authorIds.has(record.authorId)) continue;
      await this.#storage.removeItem(key);
      cleared++;
    }
    if (cleared > 0) await resetCacheOrder(this.#storage, this.appId, collection ?? null);
    return cleared;
  }
}

/** 面向存储后端的轻量 service 视图：页面 ServiceStore 与 Worker 侧 Responder 共用。 */
export class StorageService {
  #appId;
  #identity;
  #storage;
  #queryPage;
  #collections = new Map();
  #cache;

  constructor(appId, { identity = null, storage = null, queryPage = null } = {}) {
    this.#appId = appId;
    this.#identity = identity;
    this.#storage = storage || getStorage(STORAGE_ID);
    // queryPage：远端分页查询钩子。Worker 侧 Responder 不需要；
    // 页面侧由 ServiceStore 注入，供 cache.sync 等复用同一入口。
    this.#queryPage = queryPage;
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

  get cache() {
    if (!this.#cache) this.#cache = new StoreCache(this);
    return this.#cache;
  }

  async queryPage(options) {
    if (!this.#queryPage) {
      throw new Error("this storage service has no remote queryPage");
    }
    return this.#queryPage(options);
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
