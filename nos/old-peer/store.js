/**
 * Peer Store MVP
 *
 * 存量数据模式：作者把记录写入本地 nos/storage，读者通过 PeerSession
 * 拉取、验签、合并和缓存。记录是自包含的，不依赖实时连接长期存在。
 *
 * 线上协议（作为 PeerSession 的 JSON app 消息）：
 *   { __noneosStore: 1, appId, type: "query", requestId, collection, authors, since, limit, cursor, includeDeleted }
 *   { __noneosStore: 1, appId, type: "get", requestId, collection, id }
 *   { __noneosStore: 1, appId, type: "records", requestId, records }
 *   { __noneosStore: 1, appId, type: "record", requestId, record }
 *   { __noneosStore: 1, appId, type: "error", requestId, code, message }
 *
 * 数据完整性约束：
 * - 所有返回记录都必须通过作者签名校验，且 authorId 必须属于请求的 authors；
 * - 响应只接受本次请求的目标 peer（缓存转发也由该 peer 应答），防止第三方抢占；
 * - 记录带单调 version，读者缓存过更高版本后拒绝回滚；
 * - updatedAt 非法或超前本地时钟过多的记录直接丢弃；
 * - 单条响应超过帧预算时返回明确错误，由调用方降低 limit 重试。
 *
 * 本地存储布局（nos/storage 的 nos-peer-store 空间）：
 *   record:{appId}:{collection}:{id}             记录本体
 *   order:{appId}:{collection}:{invTime}:{id}    存活记录顺序索引（无值）
 *   del:{appId}:{collection}:{invTime}:{id}      tombstone 顺序索引
 *   cache:{appId}:{collection}:{authorId}:{id}   读者缓存
 *   corder:... / cdel:...                        缓存顺序索引（含 cachedAt，供 TTL 过滤）
 *   share:{appId}                                缓存转发配置
 *   order-ready / corder-ready                   索引就绪标记（缺失时按旧数据重建）
 */
import { getStorage } from "../storage/main.js";
import { getHash } from "../util/hash/get-hash.js";
import { verifySignature } from "./identity.js";
import { mergeSharedRecords } from "./store-share.js";
import {
  compareFreshness,
  compareRecords,
  isValidRecordTime,
  parseTime,
  recordPayload,
  recordTime,
  versionOf,
} from "./store-record.js";

const STORAGE_ID = "nos-peer-store";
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
const PROTOCOL = "__noneosStore";

/** 单条 Store 响应允许的最大 JSON 字节数（小于 PeerSession 1MB 的帧上限）。 */
export const MAX_STORE_RESPONSE_BYTES = 512 * 1024;

// 13 位时间戳 + 取反，保证字典序 = updatedAt 倒序。
const MAX_TIME = 9_999_999_999_999;
const encoder = new TextEncoder();

const encodeTime = (time) =>
  String(Math.max(0, Math.min(MAX_TIME, MAX_TIME - time))).padStart(13, "0");

const decodeTime = (text) => MAX_TIME - Number(text);

const cursorOf = (record) => ({
  updatedAt: record.updatedAt,
  id: record.id,
});

const isAfterCursor = (record, cursor) => {
  if (!cursor) return true;
  const time = recordTime(record);
  const cursorTime = parseTime(cursor.updatedAt);
  if (time === null) return false;
  if (cursorTime === null) return true;
  if (time !== cursorTime) return time < cursorTime;
  return String(record.id) < String(cursor.id);
};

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
    if (cursorTime !== null) {
      if (parsed.time > cursorTime) continue;
      if (parsed.time === cursorTime && !(String(parsed.id) < String(cursor.id))) {
        continue;
      }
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

const normalizeAuthorIds = (from) => {
  const list = Array.isArray(from) ? from : from ? [from] : [];
  return new Set(
    list
      .map((item) => (typeof item === "string" ? item : item?.id))
      .filter(Boolean),
  );
};

const normalizeLimit = (limit, fallback = 20, max = 200) => {
  const value = Number.isInteger(limit) ? limit : fallback;
  return Math.min(Math.max(value, 1), max);
};

/** 限并发执行，返回 allSettled 形状的结果数组。 */
const runPool = async (items, concurrency, worker) => {
  const results = new Array(items.length);
  const requested = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 8;
  const size = Math.max(1, Math.min(requested, items.length));
  let next = 0;
  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = {
          status: "fulfilled",
          value: await worker(items[index], index),
        };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(runners);
  return results;
};

const recordMatches = (
  record,
  { appId, collection, since, cursor, includeDeleted = false },
) => {
  if (!record || record.appId !== appId || record.collection !== collection) {
    return false;
  }
  // 时间非法/远未来的记录无法参与排序与分页，直接视为无效。
  if (!isValidRecordTime(record)) return false;
  if (!includeDeleted && record.deleted) return false;
  if (!isAfterCursor(record, cursor)) return false;
  if (Number.isFinite(since) && recordTime(record) <= since) {
    return false;
  }
  return true;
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

/** 缓存被清空/删除后顺序索引可能残留，整体重建比逐条维护更省心。 */
const resetCacheOrder = async (storage, appId) => {
  const stale = [];
  for (const prefix of [
    `${CACHE_ORDER_PREFIX}${appId}:`,
    `${CACHE_DEL_PREFIX}${appId}:`,
    `${CACHE_READY_PREFIX}${appId}:`,
  ]) {
    for await (const key of storage.keys({ start: prefix })) {
      if (!key.startsWith(prefix)) break;
      stale.push(key);
    }
  }
  for (const key of stale) await storage.removeItem(key);
};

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
    // 同一个浏览器 store 可能被多个 PeerUser 共用；本地记录必须属于当前身份。
    const owner = this.#service.node.identity?.id;
    if (record && owner && record.authorId !== owner) return null;
    return record;
  }

  async getLocal(id) {
    return this.#load(id);
  }

  async put(payload, { id = crypto.randomUUID() } = {}) {
    const identity = this.#service.node.identity;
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
    const identity = this.#service.node.identity;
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

    const owner = this.#service.node.identity?.id;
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
   *
   * 默认保留 90 天；删得太早会让还没同步过删除的读者"复活"旧记录，
   * 所以默认值偏保守，且不自动执行。
   */
  async pruneTombstones({
    olderThanMs = 90 * 24 * 60 * 60 * 1000,
    now = Date.now(),
  } = {}) {
    const appId = this.#service.appId;
    const collection = this.#name;
    const owner = this.#service.node.identity?.id;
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
      // 同一浏览器可能有多个本地身份，只清理当前身份自己的 tombstone。
      if (owner && record.authorId !== owner) continue;
      await this.#storage.removeItem(recordKey);
      await this.#storage.removeItem(key);
      if (record.deleted) removed++;
    }
    return { removed };
  }
}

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
    let cursor = null;
    let pages = 0;
    let fetched = 0;
    let updated = 0;
    let skipped = 0;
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
      if (
        cursor &&
        cursor.updatedAt === page.nextCursor.updatedAt &&
        cursor.id === page.nextCursor.id
      ) {
        break;
      }
      cursor = page.nextCursor;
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
      cursor,
      errors,
      partial: errors.length > 0,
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
   * 按年龄和总条数清理读者缓存（包含缓存里的 tombstone）。
   * 返回 { removed }。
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
    if (cleared > 0) await resetCacheOrder(this.#storage, this.appId);
    return cleared;
  }
}

export class ServiceStore {
  #node;
  #appId;
  #storage;
  #pending = new Map();
  #collections = new Map();
  #cache;
  #requestSeq = 1;
  #unbindMessage;

  constructor(node, appId, { storage } = {}) {
    this.#node = node;
    this.#appId = appId;
    this.#storage = storage || getStorage(STORAGE_ID);
    this.#unbindMessage = node.on("message", (message) => {
      this.#handleMessage(message);
    });
  }

  get appId() {
    return this.#appId;
  }

  get node() {
    return this.#node;
  }

  get storage() {
    return this.#storage;
  }

  get cache() {
    if (!this.#cache) this.#cache = new StoreCache(this);
    return this.#cache;
  }

  collection(name) {
    if (typeof name !== "string" || !name) {
      throw new TypeError("collection name must be a non-empty string");
    }
    let collection = this.#collections.get(name);
    if (!collection) {
      collection = new StoreCollection(this, name);
      this.#collections.set(name, collection);
    }
    return collection;
  }

  /**
   * 按稳定顺序分页拉取记录。
   *
   * - from：要询问的 peer（缓存转发场景传转发者）
   * - authors：可接受的作者集合，默认等于 from；返回记录必须由集合内作者签名
   *
   * 返回 { records, nextCursor, errors, partial }；cursor 为 { updatedAt, id }。
   * errors 记录失败作者（{ peerId, message, code }），partial 表示结果不完整。
   * concurrency 限制同时请求的作者数；maxResponseBytes 限制本页总响应预算。
   */
  async queryPage({
    from = [],
    authors = null,
    collection,
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
    timeout = 3000,
    concurrency = 8,
    maxResponseBytes = 4 * 1024 * 1024,
  } = {}) {
    if (typeof collection !== "string" || !collection) {
      throw new TypeError("queryPage requires a collection");
    }
    const peers = this.#normalizePeers(from);
    const authorIds = authors == null
      ? new Set(peers.map((peer) => peer.id))
      : normalizeAuthorIds(authors);
    if (peers.length === 0 || authorIds.size === 0) {
      return { records: [], nextCursor: null, errors: [], partial: false };
    }

    let pageSize = normalizeLimit(limit);
    for (;;) {
      try {
        return await this.#queryPageOnce({
          peers,
          authorIds,
          collection,
          since,
          pageSize,
          cursor,
          includeDeleted,
          timeout,
          concurrency,
          maxResponseBytes,
        });
      } catch (err) {
        // 响应超出帧预算时，整页降低 limit 重试，保证分页边界不错位。
        if (err?.code === "response-too-large" && pageSize > 1) {
          pageSize = Math.max(1, Math.floor(pageSize / 2));
          continue;
        }
        throw err;
      }
    }
  }

  /** 兼容旧调用的便捷版本，只返回当前页记录。 */
  async query(options = {}) {
    const page = await this.queryPage(options);
    return page.records;
  }

  async get(
    authorId,
    collection,
    id,
    { timeout = 3000, includeDeleted = false } = {},
  ) {
    const author = typeof authorId === "string" ? authorId : authorId?.id;
    const peer = typeof authorId === "string" ? this.#node.peer(authorId) : authorId;
    if (typeof collection !== "string" || typeof id !== "string" || !collection || !id || !author) {
      throw new TypeError("get requires an author, collection and id");
    }
    const result = await this.#requestFrom(peer, { type: "get", collection, id }, timeout);
    const record = result?.record ?? null;
    if (!record || !(await verifyRecord(record))) return null;
    // 响应必须真的属于请求的作者/应用/集合/记录，不能接受任意自洽记录。
    if (
      record.appId !== this.#appId ||
      record.collection !== collection ||
      record.id !== id ||
      record.authorId !== author
    ) return null;
    if (record.deleted && !includeDeleted) return null;
    // 已知更高版本时拒绝回滚。
    const known = await this.cache._versionOf(author, collection, id);
    if (known && compareFreshness(known, record) > 0) return null;
    return record;
  }

  close() {
    this.#unbindMessage?.();
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("store service closed"));
    }
    this.#pending.clear();
  }

  async #queryPageOnce({
    peers,
    authorIds,
    collection,
    since,
    pageSize,
    cursor,
    includeDeleted,
    timeout,
    concurrency,
    maxResponseBytes,
  }) {
    const budget = Number.isFinite(maxResponseBytes) && maxResponseBytes > 0
      ? maxResponseBytes
      : 4 * 1024 * 1024;
    let usedBytes = 0;

    const results = await runPool(peers, Math.max(1, concurrency), async (peer) => {
      const response = await this.#requestFrom(peer, {
        type: "query",
        collection,
        authors: [...authorIds],
        since,
        limit: pageSize,
        cursor,
        includeDeleted,
      }, timeout);

      const records = response?.records;
      if (Array.isArray(records)) {
        usedBytes += encoder.encode(JSON.stringify(records)).byteLength;
        if (usedBytes > budget) {
          const error = new Error(
            `store response budget exceeded: ${usedBytes} > ${budget} bytes`,
          );
          error.code = "response-too-large";
          throw error;
        }
      }
      return response;
    });

    const errors = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") continue;
      if (result.reason?.code === "response-too-large") throw result.reason;
      errors.push({
        peerId: peers[index]?.id ?? null,
        message: result.reason?.message || String(result.reason),
        code: result.reason?.code || null,
      });
    }

    const recordsByKey = new Map();
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      for (const record of result.value?.records || []) {
        if (!recordMatches(record, {
          appId: this.#appId,
          collection,
          since,
          cursor,
          includeDeleted,
        })) continue;
        // 关键约束：作者必须在请求的 authors 集合里，内容必须验签通过。
        if (!authorIds.has(record.authorId)) continue;
        if (!(await verifyRecord(record))) continue;
        const key = `${record.authorId}:${record.id}`;
        const existing = recordsByKey.get(key);
        if (!existing || compareFreshness(record, existing) > 0) {
          recordsByKey.set(key, record);
        }
      }
    }

    const candidates = [...recordsByKey.values()].sort(compareRecords);
    const window = candidates.slice(0, pageSize);
    const records = [];
    for (const record of window) {
      // 缓存里已有更高版本时不接受旧版本（防回滚）。
      const known = await this.cache._versionOf(record.authorId, collection, record.id);
      if (known && compareFreshness(known, record) > 0) continue;
      records.push(record);
    }

    // 游标必须按"本页考察到的最后一条候选"推进：被防回滚丢弃的记录
    // 不能让分页提前结束，否则后面的旧记录永远拿不到。
    return {
      records,
      nextCursor: candidates.length >= pageSize && window.length > 0
        ? cursorOf(window.at(-1))
        : null,
      errors,
      partial: errors.length > 0,
    };
  }

  #normalizePeers(from) {
    const list = Array.isArray(from) ? from : [from];
    const seen = new Set();
    const peers = [];
    for (const item of list) {
      const id = typeof item === "string" ? item : item?.id;
      if (!id || id === this.#node.id || seen.has(id)) continue;
      seen.add(id);
      peers.push(typeof item === "string" ? this.#node.peer(item) : item);
    }
    return peers;
  }

  async #requestFrom(peer, payload, timeout = 3000) {
    try {
      return await this.#requestOnce(peer, payload, timeout);
    } catch (error) {
      // 响应过大换一条 Relay 也还是大，直接交给外层降 limit。
      if (error?.code === "response-too-large") throw error;
      const candidates = (typeof this.#node.peers === "function"
        ? this.#node.peers(peer.id)
        : (this.#node.peers || []))
        .filter((item) => item !== peer && item.state !== "closed");
      if (candidates.length === 0) throw error;
      return this.#requestOnce(candidates[0], payload, timeout);
    }
  }

  #requestOnce(peer, payload, timeout = 3000) {
    const peerId = typeof peer === "string" ? peer : peer?.id;
    if (!peerId) {
      return Promise.reject(new TypeError("store request requires a peer"));
    }
    // requestId 带随机段：避免多标签页同毫秒同序号撞车，也降低被枚举的概率。
    const nonce = Math.random().toString(36).slice(2, 10);
    const requestId = `store_${Date.now().toString(36)}_${this.#requestSeq++}_${nonce}`;
    const request = {
      [PROTOCOL]: 1,
      appId: this.#appId,
      requestId,
      ...payload,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error(`store request timeout: ${requestId}`));
      }, timeout);
      this.#pending.set(requestId, {
        peerId,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      peer.sendJson(request).catch((error) => {
        const pending = this.#pending.get(requestId);
        if (!pending) return;
        this.#pending.delete(requestId);
        pending.reject(error);
      });
    });
  }

  async #reply(to, payload) {
    const peer = this.#node.peer(to);
    const size = encoder.encode(JSON.stringify(payload)).byteLength;
    if (size > MAX_STORE_RESPONSE_BYTES) {
      await peer.sendJson({
        [PROTOCOL]: 1,
        appId: this.#appId,
        type: "error",
        requestId: payload.requestId,
        code: "response-too-large",
        message: `store response is ${size} bytes, over the ${MAX_STORE_RESPONSE_BYTES} byte budget`,
      }).catch((err) => {
        console.warn("[Store] send error response failed:", err);
      });
      return;
    }
    await peer.sendJson(payload).catch((err) => {
      console.warn("[Store] send response failed:", err);
    });
  }

  async #handleMessage(message) {
    let data;
    try {
      data = message.json();
    } catch {
      return;
    }
    if (!data || data[PROTOCOL] !== 1 || data.appId !== this.#appId) return;

    if (data.type === "records" || data.type === "record" || data.type === "error") {
      const pending = this.#pending.get(data.requestId);
      if (!pending) return;
      // 只接受本次请求目标 peer 的响应；第三方无法抢先应答。
      if (message.from !== pending.peerId) {
        console.warn(
          `[Store] ignored response from ${message.from}, expected ${pending.peerId}`,
        );
        return;
      }
      this.#pending.delete(data.requestId);
      if (data.type === "error") {
        const error = new Error(data.message || "store request failed");
        if (data.code) error.code = data.code;
        pending.reject(error);
        return;
      }
      pending.resolve(data.type === "records"
        ? { records: data.records, nextCursor: data.nextCursor }
        : { record: data.record });
      return;
    }

    if (!message.from) return;
    if (typeof data.collection !== "string" || !data.collection) return;
    const collection = this.collection(data.collection);
    const requestedAuthors = Array.isArray(data.authors) && data.authors.length > 0
      ? new Set(data.authors.filter((id) => typeof id === "string" && id))
      : null;
    const matches = (record) => recordMatches(record, {
      appId: this.#appId,
      collection: data.collection,
      since: data.since,
      cursor: data.cursor,
      includeDeleted: data.includeDeleted,
    }) && (!requestedAuthors || requestedAuthors.has(record.authorId));

    if (data.type === "query") {
      const limit = normalizeLimit(data.limit);
      const local = await collection.listLocal({
        since: data.since,
        limit,
        cursor: data.cursor,
        includeDeleted: data.includeDeleted,
      });
      const shared = await this.cache.sharedPage({
        collection: data.collection,
        since: data.since,
        limit,
        cursor: data.cursor,
        includeDeleted: data.includeDeleted,
      });

      const records = mergeSharedRecords({ local, shared, limit, matches });
      await this.#reply(message.from, {
        [PROTOCOL]: 1,
        appId: this.#appId,
        type: "records",
        requestId: data.requestId,
        records,
      });
      return;
    }

    if (data.type === "get") {
      const record = await collection.getLocal(data.id);
      await this.#reply(message.from, {
        [PROTOCOL]: 1,
        appId: this.#appId,
        type: "record",
        requestId: data.requestId,
        record,
      });
    }
  }
}

export class PeerService {
  #node;
  #appId;
  #store;

  constructor(node, appId, options = {}) {
    if (!node || typeof node.on !== "function") {
      throw new TypeError("PeerService requires a PeerRuntime or RelayNode");
    }
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("PeerService requires an appId");
    }
    this.#node = node;
    this.#appId = appId;
    this.#store = new ServiceStore(node, appId, options);
  }

  get node() {
    return this.#node;
  }

  get appId() {
    return this.#appId;
  }

  get store() {
    return this.#store;
  }

  find(options = {}) {
    return this.#node.services.find(this.#appId, options);
  }

  serve() {
    return this.#node.services.serve(this.#appId);
  }

  close() {
    this.#store.close();
    this.#node.services?._remove?.(this.#appId);
  }
}
