/**
 * Peer Store MVP
 *
 * 存量数据模式：作者把记录写入本地 nos/storage，读者通过 PeerSession
 * 拉取、验签、合并和缓存。记录是自包含的，不依赖实时连接长期存在。
 *
 * 线上协议（作为 PeerSession 的 JSON app 消息）：
 *   { __noneosStore: 1, appId, type: "query", requestId, collection, since, limit, cursor, includeDeleted }
 *   { __noneosStore: 1, appId, type: "get", requestId, collection, id }
 *   { __noneosStore: 1, appId, type: "records", requestId, records }
 *   { __noneosStore: 1, appId, type: "record", requestId, record }
 */
import { getStorage } from "../storage/main.js";
import { getHash } from "../util/hash/get-hash.js";
import { verifySignature } from "./identity.js";
import { isShareFresh, mergeSharedRecords } from "./store-share.js";

const STORAGE_ID = "nos-peer-store";
const KEY_PREFIX = "record:";
const CACHE_PREFIX = "cache:";
const SHARE_KEY = (appId) => `share:${appId}`;
const PROTOCOL = "__noneosStore";
let storeAdapter = null;

/** 测试或嵌入环境可注入兼容 nos/storage 的存储实现。 */
export const setStoreStorage = (adapter) => {
  storeAdapter = adapter || null;
};

const db = () => storeAdapter || (storeAdapter = getStorage(STORAGE_ID));

const recordPayload = (record) => {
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
  // 只给 tombstone 加删除标记；普通记录的签名保持向后兼容。
  if (record.deleted) payload.deleted = true;
  return JSON.stringify(payload);
};

const compareRecords = (a, b) => {
  const timeA = Date.parse(a.updatedAt);
  const timeB = Date.parse(b.updatedAt);
  if (timeA !== timeB) return timeB - timeA;
  return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0;
};

const cursorOf = (record) => ({
  updatedAt: record.updatedAt,
  id: record.id,
});

const isAfterCursor = (record, cursor) => {
  if (!cursor) return true;
  const time = Date.parse(record.updatedAt);
  const cursorTime = Date.parse(cursor.updatedAt);
  if (!Number.isFinite(time) || !Number.isFinite(cursorTime)) return true;
  if (time !== cursorTime) return time < cursorTime;
  return String(record.id) < String(cursor.id);
};

const keyFor = (appId, collection, id) =>
  `${KEY_PREFIX}${appId}:${collection}:${id}`;

const cacheKeyFor = (appId, collection, authorId, id) =>
  `${CACHE_PREFIX}${appId}:${collection}:${authorId}:${id}`;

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

const recordMatches = (
  record,
  { appId, collection, since, cursor, includeDeleted = false },
) => {
  if (!record || record.appId !== appId || record.collection !== collection) {
    return false;
  }
  if (!includeDeleted && record.deleted) return false;
  if (!isAfterCursor(record, cursor)) return false;
  if (Number.isFinite(since) && Date.parse(record.updatedAt) <= since) {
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

export class StoreCollection {
  #service;
  #name;

  constructor(service, name) {
    this.#service = service;
    this.#name = name;
  }

  get name() {
    return this.#name;
  }

  async #loadRaw(id) {
    return db().getItem(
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
    const current = raw;
    const now = new Date().toISOString();
    const record = {
      appId: this.#service.appId,
      collection: this.#name,
      id,
      authorId: identity.id,
      publicKey: identity.publicKey,
      createdAt: current?.createdAt || now,
      updatedAt: now,
      payload,
    };
    record.signature = await identity.sign(recordPayload(record));
    await db().setItem(
      keyFor(this.#service.appId, this.#name, id),
      record,
    );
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

    const record = {
      ...current,
      updatedAt: new Date().toISOString(),
      payload: null,
      deleted: true,
    };
    record.signature = await identity.sign(recordPayload(record));
    await db().setItem(
      keyFor(this.#service.appId, this.#name, id),
      record,
    );
    return record;
  }

  async listLocal({
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
  } = {}) {
    const prefix = `${KEY_PREFIX}${this.#service.appId}:${this.#name}:`;
    const owner = this.#service.node.identity?.id;
    const records = [];
    for await (const key of db().keys()) {
      if (!key.startsWith(prefix)) continue;
      const record = await db().getItem(key);
      if (!recordMatches(record, {
        appId: this.#service.appId,
        collection: this.#name,
        since,
        cursor,
        includeDeleted,
      })) continue;
      if (owner && record.authorId !== owner) continue;
      records.push(record);
    }
    return records
      .sort(compareRecords)
      .slice(0, normalizeLimit(limit));
  }
}

export class StoreCache {
  #service;
  #shares = new Map();
  #sharesLoaded = false;

  constructor(service) {
    this.#service = service;
  }

  get appId() {
    return this.#service.appId;
  }

  async #load(authorId, collection, id) {
    return db().getItem(cacheKeyFor(this.appId, collection, authorId, id));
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
        !record.id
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
      const existing = await db().getItem(key);
      if (
        existing &&
        Date.parse(existing.updatedAt) >= Date.parse(record.updatedAt)
      ) {
        skipped++;
        continue;
      }
      await db().setItem(key, {
        ...record,
        cachedAt: new Date().toISOString(),
      });
      updated++;
    }
    return { updated, skipped };
  }

  async #loadShares() {
    if (this.#sharesLoaded) return;
    const saved = await db().getItem(SHARE_KEY(this.appId));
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
    await db().setItem(SHARE_KEY(this.appId), data);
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

    const pageSize = normalizeLimit(limit);
    const records = [];
    let nextCursor = cursor;
    let pages = 0;

    // 先过滤 TTL 再截断；否则过期记录会占满一页，让同步提前结束。
    while (records.length < pageSize && pages++ < 1000) {
      const page = await this.queryPage({
        from: config.authorIds,
        collection,
        since,
        limit: pageSize,
        cursor: nextCursor,
        includeDeleted,
      });
      if (page.records.length === 0) break;
      for (const record of page.records) {
        if (!isShareFresh(record, config.ttl)) continue;
        records.push(record);
        if (records.length >= pageSize) break;
      }
      if (!page.nextCursor) break;
      if (
        nextCursor &&
        nextCursor.updatedAt === page.nextCursor.updatedAt &&
        nextCursor.id === page.nextCursor.id
      ) break;
      nextCursor = page.nextCursor;
    }
    return records;
  }

  /**
   * 把多个作者的记录同步到本地缓存。
   * 只写入 updatedAt 更新的记录；tombstone 也会被缓存。
   */
  async sync({
    from = [],
    collection,
    since = 0,
    limit = 50,
    timeout = 3000,
    maxPages = 1000,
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

    while (pages < maxPages) {
      const page = await this.#service.queryPage({
        from,
        collection,
        since,
        limit: pageSize,
        cursor,
        includeDeleted: true,
        timeout,
      });
      pages++;
      fetched += page.records.length;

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

    return { fetched, updated, skipped, pages, cursor };
  }

  async queryPage({
    from = [],
    collection,
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
  } = {}) {
    if (typeof collection !== "string" || !collection) {
      throw new TypeError("cache.queryPage requires a collection");
    }
    const authorIds = normalizeAuthorIds(from);
    const pageSize = normalizeLimit(limit);
    const prefix = `${CACHE_PREFIX}${this.appId}:${collection}:`;
    const records = [];

    for await (const key of db().keys()) {
      if (!key.startsWith(prefix)) continue;
      const record = await db().getItem(key);
      if (!record || !recordMatches(record, {
        appId: this.appId,
        collection,
        since,
        cursor,
        includeDeleted,
      })) continue;
      if (authorIds.size > 0 && !authorIds.has(record.authorId)) continue;
      if (!(await verifyRecord(record))) continue;
      records.push(record);
    }

    records.sort(compareRecords);
    const page = records.slice(0, pageSize);
    return {
      records: page,
      nextCursor: page.length === pageSize ? cursorOf(page.at(-1)) : null,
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

  async clear({ from = [], collection } = {}) {
    const authorIds = normalizeAuthorIds(from);
    const prefix = collection
      ? `${CACHE_PREFIX}${this.appId}:${collection}:`
      : `${CACHE_PREFIX}${this.appId}:`;
    let cleared = 0;
    for await (const key of db().keys()) {
      if (!key.startsWith(prefix)) continue;
      const record = await db().getItem(key);
      if (!record) continue;
      if (authorIds.size > 0 && !authorIds.has(record.authorId)) continue;
      await db().removeItem(key);
      cleared++;
    }
    return cleared;
  }
}

export class ServiceStore {
  #node;
  #appId;
  #pending = new Map();
  #collections = new Map();
  #cache;
  #requestSeq = 1;
  #unbindMessage;

  constructor(node, appId) {
    this.#node = node;
    this.#appId = appId;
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
   * 按稳定顺序分页拉取多个作者的记录。
   * 返回 { records, nextCursor }；cursor 为 { updatedAt, id }。
   */
  async queryPage({
    from = [],
    collection,
    since = 0,
    limit = 20,
    cursor = null,
    includeDeleted = false,
    timeout = 3000,
  } = {}) {
    if (typeof collection !== "string" || !collection) {
      throw new TypeError("queryPage requires a collection");
    }
    const peers = this.#normalizePeers(from);
    const pageSize = normalizeLimit(limit);
    if (peers.length === 0) return { records: [], nextCursor: null };

    const results = await Promise.allSettled(
      peers.map((peer) => this.#requestFrom(peer, {
        type: "query",
        collection,
        since,
        limit: pageSize,
        cursor,
        includeDeleted,
      }, timeout)),
    );

    const recordsByKey = new Map();
    for (const result of results) {
      if (result.status !== "fulfilled" || !Array.isArray(result.value)) continue;
      for (const record of result.value) {
        if (!recordMatches(record, {
          appId: this.#appId,
          collection,
          since,
          cursor,
          includeDeleted,
        })) continue;
        if (!(await verifyRecord(record))) continue;
        const key = `${record.authorId}:${record.id}`;
        const existing = recordsByKey.get(key);
        // 同一记录可能同时来自多条 Relay；保留 updatedAt 最新的一份。
        if (!existing || Date.parse(record.updatedAt) > Date.parse(existing.updatedAt)) {
          recordsByKey.set(key, record);
        }
      }
    }

    const records = [...recordsByKey.values()].sort(compareRecords);
    const page = records.slice(0, pageSize);
    return {
      records: page,
      nextCursor: page.length === pageSize ? cursorOf(page.at(-1)) : null,
    };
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
    if (typeof collection !== "string" || typeof id !== "string" || !author) {
      throw new TypeError("get requires an author, collection and id");
    }
    const record = await this.#requestFrom(peer, { type: "get", collection, id }, timeout);
    if (!record || !(await verifyRecord(record))) return null;
    // 响应必须真的属于请求的作者/应用/集合/记录，不能接受任意自洽记录。
    if (
      record.appId !== this.#appId ||
      record.collection !== collection ||
      record.id !== id ||
      record.authorId !== author
    ) return null;
    if (record.deleted && !includeDeleted) return null;
    return record;
  }

  close() {
    this.#unbindMessage?.();
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("store service closed"));
    }
    this.#pending.clear();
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
      const candidates = (typeof this.#node.peers === "function"
        ? this.#node.peers(peer.id)
        : (this.#node.peers || []))
      .filter((item) => item !== peer && item.state !== "closed");
      if (candidates.length === 0) throw error;
      return this.#requestOnce(candidates[0], payload, timeout);
    }
  }

  #requestOnce(peer, payload, timeout = 3000) {
    const requestId = `store_${Date.now().toString(36)}_${this.#requestSeq++}`;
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

  async #handleMessage(message) {
    let data;
    try {
      data = message.json();
    } catch {
      return;
    }
    if (!data || data[PROTOCOL] !== 1 || data.appId !== this.#appId) return;

    if (data.type === "records" || data.type === "record") {
      const pending = this.#pending.get(data.requestId);
      if (!pending) return;
      this.#pending.delete(data.requestId);
      pending.resolve(data.type === "records" ? data.records : data.record);
      return;
    }

    if (typeof data.collection !== "string" || !data.collection) return;
    const collection = this.collection(data.collection);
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

      const records = mergeSharedRecords({
        local,
        shared,
        limit,
        matches: (record) => recordMatches(record, {
          appId: this.#appId,
          collection: data.collection,
          since: data.since,
          cursor: data.cursor,
          includeDeleted: data.includeDeleted,
        }),
      });

      await this.#node.peer(message.from).sendJson({
        [PROTOCOL]: 1,
        appId: this.#appId,
        type: "records",
        requestId: data.requestId,
        records,
      }).catch(() => {});
    } else if (data.type === "get") {
      const record = await collection.getLocal(data.id);
      await this.#node.peer(message.from).sendJson({
        [PROTOCOL]: 1,
        appId: this.#appId,
        type: "record",
        requestId: data.requestId,
        record,
      }).catch(() => {});
    }
  }
}

export class PeerService {
  #node;
  #appId;
  #store;

  constructor(node, appId) {
    if (!node || typeof node.on !== "function") {
      throw new TypeError("PeerService requires a PeerNode");
    }
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("PeerService requires an appId");
    }
    this.#node = node;
    this.#appId = appId;
    this.#store = new ServiceStore(node, appId);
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
