/**
 * Store 线上协议层
 *
 * 协议（作为 PeerSession 的 JSON app 消息）：
 *   { __noneosStore: 1, appId, type: "query", requestId, collection, authors, since, limit, cursor, includeDeleted }
 *   { __noneosStore: 1, appId, type: "get", requestId, collection, id }
 *   { __noneosStore: 1, appId, type: "records", requestId, records, nextCursor }
 *   { __noneosStore: 1, appId, type: "record", requestId, record }
 *   { __noneosStore: 1, appId, type: "error", requestId, code, message }
 *
 * 数据完整性约束：
 * - 所有返回记录都必须通过作者签名校验，且 authorId 必须属于请求的 authors；
 * - 响应只接受本次请求的目标 peer（缓存转发也由该 peer 应答），防止第三方抢占；
 * - 记录带单调 version，读者缓存过更高版本后拒绝回滚；
 * - 单条响应超过帧预算时返回明确错误，由调用方降低 limit 重试。
 *
 * 与旧版的差异（5.1）：
 * - 应答方只存在一份：运行在账号级 PeerCore（Worker）里。旧版每个打开过
 *   该 appId 的标签页都会应答，同一查询会被扫描/回复多次。
 * - 请求失败不再做"换一条 Relay 重试"——runtime 层的链路 failover 已经
 *   覆盖该场景，旧版这段代码因拿不到第二个 Peer 实例而是死代码。
 */
import {
  MAX_STORE_RESPONSE_BYTES,
  StorageService,
  compareFreshness,
  compareRecords,
  normalizeAuthorIds,
  normalizeLimit,
  recordMatches,
  verifyRecord,
} from "./store-local.js";

export const PROTOCOL = "__noneosStore";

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

const encoder = new TextEncoder();

/** 合并本地记录与转发缓存：同一 authorId:id 只保留更新的一份，再按全序截断。 */
const mergeRecords = ({ local = [], shared = [], limit = 20, matches = () => true } = {}) => {
  const byKey = new Map();
  for (const record of [...local, ...shared]) {
    if (!record || !matches(record)) continue;
    const key = `${record.authorId}:${record.id}`;
    const existing = byKey.get(key);
    if (!existing || compareFreshness(record, existing) > 0) {
      byKey.set(key, record);
    }
  }
  return [...byKey.values()].sort(compareRecords).slice(0, limit);
};

/* --------------------------- 应答方（PeerCore 内） -------------------------- */

/**
 * StoreResponder：账号内唯一的查询应答者。
 *
 * 任何标签页都可以发起查询，但应答统一由 Worker 完成——它持有与页面
 * 相同的 nos/storage 数据与身份，只读、不写。
 */
export class StoreResponder {
  #identity;
  #storage;
  #send;
  #services = new Map();

  constructor({ identity, storage = null, send }) {
    if (!identity?.userId) throw new TypeError("StoreResponder requires an identity");
    if (typeof send !== "function") throw new TypeError("StoreResponder requires send()");
    this.#identity = identity;
    this.#storage = storage;
    this.#send = send;
  }

  #serviceFor(appId) {
    let service = this.#services.get(appId);
    if (!service) {
      service = new StorageService(appId, {
        identity: this.#identity,
        storage: this.#storage ?? undefined,
      });
      this.#services.set(appId, service);
    }
    return service;
  }

  /**
   * 尝试处理一条业务消息；返回 true 表示这是 Store 协议的查询/读取请求
   * 且已应答。响应类消息（records/record/error）返回 false，交给页面侧。
   */
  async handle(from, data) {
    if (!data || data[PROTOCOL] !== 1 || !from) return false;
    if (data.type !== "query" && data.type !== "get") return false;
    if (typeof data.collection !== "string" || !data.collection) return false;

    try {
      if (data.type === "query") {
        await this.#answerQuery(from, data);
      } else {
        await this.#answerGet(from, data);
      }
    } catch (err) {
      await this.#reply(from, {
        [PROTOCOL]: 1,
        appId: data.appId,
        type: "error",
        requestId: data.requestId,
        code: "store-responder-failed",
        message: err?.message || String(err),
      });
    }
    return true;
  }

  async #answerQuery(from, data) {
    const service = this.#serviceFor(data.appId);
    const collection = service.collection(data.collection);
    const requestedAuthors = Array.isArray(data.authors) && data.authors.length > 0
      ? new Set(data.authors.filter((id) => typeof id === "string" && id))
      : null;
    const matches = (record) => recordMatches(record, {
      appId: data.appId,
      collection: data.collection,
      since: data.since,
      cursor: data.cursor,
      includeDeleted: data.includeDeleted,
    }) && (!requestedAuthors || requestedAuthors.has(record.authorId));

    const limit = normalizeLimit(data.limit);
    const local = await collection.listLocal({
      since: data.since,
      limit,
      cursor: data.cursor,
      includeDeleted: data.includeDeleted,
    });
    const shared = await service.cache.sharedPage({
      collection: data.collection,
      since: data.since,
      limit,
      cursor: data.cursor,
      includeDeleted: data.includeDeleted,
    });

    const records = mergeRecords({ local, shared, limit, matches });
    await this.#reply(from, {
      [PROTOCOL]: 1,
      appId: data.appId,
      type: "records",
      requestId: data.requestId,
      records,
    });
  }

  async #answerGet(from, data) {
    if (typeof data.id !== "string" || !data.id) return;
    const service = this.#serviceFor(data.appId);
    const record = await service.collection(data.collection).getLocal(data.id);
    await this.#reply(from, {
      [PROTOCOL]: 1,
      appId: data.appId,
      type: "record",
      requestId: data.requestId,
      record,
    });
  }

  async #reply(to, payload) {
    const size = encoder.encode(JSON.stringify(payload)).byteLength;
    if (size > MAX_STORE_RESPONSE_BYTES) {
      await this.#send(to, {
        [PROTOCOL]: 1,
        appId: payload.appId,
        type: "error",
        requestId: payload.requestId,
        code: "response-too-large",
        message: `store response is ${size} bytes, over the ${MAX_STORE_RESPONSE_BYTES} byte budget`,
      }).catch((err) => {
        console.warn("[Store] send error response failed:", err);
      });
      return;
    }
    await this.#send(to, payload).catch((err) => {
      console.warn("[Store] send response failed:", err);
    });
  }
}

/* ------------------------------ 请求方（页面侧） ---------------------------- */

/**
 * ServiceStore：一个 appId 的数据服务（页面侧）。
 *
 * node 是消息外观对象（PeerUser / PeerClient），需要提供：
 *   on("message", handler)   收到远端消息（PeerMessage 形状）
 *   peer(peerId) -> Peer     具备 sendJson 的远端句柄
 *   identity                 本地 PeerIdentity（写入/读取归属判断）
 *   id                       本地 userId
 */
export class ServiceStore {
  #node;
  #appId;
  #local;
  #pending = new Map();
  #requestSeq = 1;
  #unbindMessage;

  constructor(node, appId, { storage } = {}) {
    if (!node || typeof node.on !== "function" || typeof node.peer !== "function") {
      throw new TypeError("ServiceStore requires a PeerUser or PeerClient facade");
    }
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("ServiceStore requires an appId");
    }
    this.#node = node;
    this.#appId = appId;
    this.#local = new StorageService(appId, {
      identity: node.identity ?? null,
      storage,
      queryPage: (options) => this.queryPage(options),
    });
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
    return this.#local.storage;
  }

  get identity() {
    return this.#local.identity;
  }

  get cache() {
    return this.#local.cache;
  }

  collection(name) {
    return this.#local.collection(name);
  }

  /**
   * 按稳定顺序分页拉取记录。
   *
   * - from：要询问的 peer（缓存转发场景传转发者）
   * - authors：可接受的作者集合，默认等于 from；返回记录必须由集合内作者签名
   *
   * 返回 { records, nextCursor, errors, partial }；cursor 为 { updatedAt, id, authorId? }。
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
        ? {
            updatedAt: window.at(-1).updatedAt,
            id: window.at(-1).id,
            ...(window.at(-1).authorId ? { authorId: window.at(-1).authorId } : {}),
          }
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
    return this.#requestOnce(peer, payload, timeout);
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
    }
  }
}

/**
 * PeerService：一个 appId 的业务入口。
 *
 * node 是 PeerUser（或具备 services 能力的 facade）：
 *   serve()  向所有已连接的 Relay 声明本 appId（Core 负责累积与断线重注册）
 *   find()   服务发现，返回在线提供者 Peer 列表
 *   store    ServiceStore（读写本地 + 拉取远端）
 */
export class PeerService {
  #node;
  #appId;
  #store;

  constructor(node, appId, options = {}) {
    if (!node || typeof node.on !== "function") {
      throw new TypeError("PeerService requires a PeerUser facade");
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
