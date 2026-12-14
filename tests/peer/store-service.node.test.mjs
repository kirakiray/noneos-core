import test from "node:test";
import assert from "node:assert/strict";

import { PeerCore } from "../../nos/peer/core.js";
import { createIdentity, PeerIdentity } from "../../nos/peer/identity/identity.js";
import { PeerMessage } from "../../nos/peer/peer.js";
import { ServiceStore } from "../../nos/peer/store/store-wire.js";
import { StorageService } from "../../nos/peer/store/store-local.js";
import { createFakeRelay } from "./helpers/fake-relay.js";
import { MemoryStorage, waitFor } from "./helpers/memory-storage.js";

const enc = (s) => new TextEncoder().encode(s);

class FakePort {
  constructor() {
    this.messages = [];
    this.onmessage = null;
  }

  postMessage(message) {
    this.messages.push(message);
  }

  start() {}

  close() {}
}

const makeCore = async ({ relay, identity, storage } = {}) => {
  identity ??= await createIdentity();
  relay.registerIdentity(identity);
  const core = new PeerCore({
    account: "test",
    createTransport: () => relay.createTransport(),
    storage,
    pins: new MemoryStorage(),
  });
  const port = new FakePort();
  await core.connectPort(port, {
    id: 1,
    type: "connect",
    account: "test",
    url: relay.url,
    identity: {
      userId: identity.userId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      card: null,
    },
  });
  return { core, port, identity };
};

/** 组装"作者写入 + 读者 ServiceStore 全链路"的环境。 */
const setup = async () => {
  const relay = createFakeRelay();
  const authorStorage = new MemoryStorage();
  const readerStorage = new MemoryStorage();
  const author = await makeCore({ relay, storage: authorStorage });
  const reader = await makeCore({ relay, storage: readerStorage });

  // 作者侧写入（与页面 StoreCollection 相同的存储层）。
  const authorIdentity = new PeerIdentity(author.identity);
  const authorService = new StorageService("blog-v1", {
    identity: authorIdentity,
    storage: authorStorage,
  });

  // 读者侧 facade：ServiceStore 的请求经 reader core 发出，响应喂回处理器。
  // Core 的广播走 port.postMessage（进 messages 数组），这里拦截并分发。
  const handlers = new Set();
  const corePost = reader.port.postMessage.bind(reader.port);
  reader.port.postMessage = (message) => {
    corePost(message);
    if (message?.type === "message") {
      for (const handler of handlers) {
        handler(new PeerMessage({
          from: message.peerId,
          to: reader.identity.userId,
          data: message.payload,
        }));
      }
    }
  };
  const facade = {
    id: reader.identity.userId,
    identity: new PeerIdentity(reader.identity),
    on: (type, handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    peer: (id) => ({
      id,
      sendJson: async (obj) => {
        await reader.core.send(id, JSON.stringify(obj));
      },
    }),
  };

  const store = new ServiceStore(facade, "blog-v1", { storage: readerStorage });
  return { author, reader, authorService, store, relay };
};

test("ServiceStore queries the responder end-to-end with cursor pagination", async () => {
  const { author, authorService, store } = await setup();

  for (const id of ["post-a", "post-b", "post-c"]) {
    await authorService.collection("posts").put({ title: id }, { id });
  }
  const authorId = author.identity.userId;

  const page1 = await store.queryPage({
    from: [authorId],
    collection: "posts",
    limit: 2,
  });
  assert.equal(page1.records.length, 2);
  assert.ok(page1.nextCursor, "page 1 must produce a cursor");
  assert.equal(page1.partial, false);
  for (const record of page1.records) {
    assert.equal(record.authorId, authorId);
    assert.equal(record.version, 1);
  }

  const page2 = await store.queryPage({
    from: [authorId],
    collection: "posts",
    limit: 2,
    cursor: page1.nextCursor,
  });
  assert.equal(page2.records.length, 1);
  assert.equal(page2.nextCursor, null);

  // 两页合并应当覆盖全部 3 条且不重复。
  const ids = [...page1.records, ...page2.records].map((record) => record.id).sort();
  assert.deepEqual(ids, ["post-a", "post-b", "post-c"]);
});

test("tombstones are excluded from queries and honored across pages", async () => {
  const { author, authorService, store } = await setup();

  await authorService.collection("posts").put({ title: "keep" }, { id: "keep" });
  await authorService.collection("posts").put({ title: "gone" }, { id: "gone" });
  await authorService.collection("posts").delete("gone");

  const page = await store.queryPage({
    from: [author.identity.userId],
    collection: "posts",
    limit: 10,
  });
  assert.deepEqual(page.records.map((record) => record.id), ["keep"]);

  // includeDeleted 与远端 get 的防回滚/过滤行为一致。
  const single = await store.get(author.identity.userId, "posts", "keep");
  assert.equal(single?.payload?.title, "keep");
  const deleted = await store.get(author.identity.userId, "posts", "gone");
  assert.equal(deleted, null);
});

test("reader cache anti-rollback rejects stale versions after sync", async () => {
  const { author, authorService, reader, store } = await setup();

  await authorService.collection("posts").put({ title: "v1" }, { id: "doc" });

  // 读者先缓存 v1。
  const cache = store.cache;
  const record = await store.get(author.identity.userId, "posts", "doc");
  assert.equal(record?.payload?.title, "v1");
  await cache.remember([record]);

  // 作者发布 v2，但读者被喂了旧版本（转发者作恶/网络乱序）。
  await authorService.collection("posts").put({ title: "v2" }, { id: "doc" });
  const stale = { ...record, payload: { title: "v1-stale" } };

  const result = await cache.remember([stale]);
  assert.equal(result.updated, 0, "stale version must be skipped");
  const cached = await cache.get(author.identity.userId, "posts", "doc");
  assert.equal(cached?.payload?.title, "v1");

  // 拉取到 v2 后可更新。
  const fresh = await store.get(author.identity.userId, "posts", "doc");
  await cache.remember([fresh]);
  const upgraded = await cache.get(author.identity.userId, "posts", "doc");
  assert.equal(upgraded?.payload?.title, "v2");
  void reader;
});

test("store requests fail with a clear error when the author is offline", async () => {
  const relay = createFakeRelay();
  const reader = await makeCore({ relay });
  const handlers = new Set();
  const facade = {
    id: reader.identity.userId,
    identity: new PeerIdentity(reader.identity),
    on: (type, handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    peer: (id) => ({
      id,
      sendJson: async (obj) => {
        // 没有作者应答：请求只会超时。
        void obj;
      },
    }),
  };
  const store = new ServiceStore(facade, "blog-v1", { storage: new MemoryStorage() });

  // 设计语义：单作者失败不抛错，进入 errors/partial，由调用方决策。
  const page = await store.queryPage({
    from: ["nonexistent-author"],
    collection: "posts",
    timeout: 1500,
  });
  assert.equal(page.records.length, 0);
  assert.equal(page.partial, true);
  assert.match(page.errors[0]?.message ?? "", /timeout/);
  void relay;
});

test("cache.sync respects maxBytes and resumes via cursor", async () => {
  const relay = createFakeRelay();
  const authorStorage = new MemoryStorage();
  const author = await makeCore({ relay, storage: authorStorage });
  const reader = await makeCore({ relay });

  const authorIdentity = new PeerIdentity(author.identity);
  const svc = new StorageService("blog-v1", { identity: authorIdentity, storage: authorStorage });
  for (const id of ["r1", "r2", "r3", "r4", "r5", "r6"]) {
    await svc.collection("posts").put({ title: id, body: "x".repeat(80) }, { id });
  }

  const readerStorage = new MemoryStorage();
  const handlers = new Set();
  const corePost = reader.port.postMessage.bind(reader.port);
  reader.port.postMessage = (message) => {
    corePost(message);
    if (message?.type === "message") {
      for (const handler of handlers) {
        handler(new PeerMessage({ from: message.peerId, to: reader.identity.userId, data: message.payload }));
      }
    }
  };
  const facade = {
    id: reader.identity.userId,
    identity: new PeerIdentity(reader.identity),
    on: (type, handler) => { handlers.add(handler); return () => handlers.delete(handler); },
    peer: (id) => ({ id, sendJson: async (obj) => { await reader.core.send(id, JSON.stringify(obj)); } }),
  };
  const store = new ServiceStore(facade, "blog-v1", { storage: readerStorage });
  const authorId = author.identity.userId;

  // 预算 400 字节：一页就超 → 截断并返回可续传 cursor。
  const first = await store.cache.sync({
    from: [authorId], collection: "posts", maxBytes: 400, limit: 2,
  });
  assert.equal(first.truncated, true);
  assert.ok(first.cursor, "truncated sync must return a resumable cursor");
  assert.ok(first.fetched >= 1 && first.fetched < 6, `partial fetch expected, got ${first.fetched}`);

  // 续传：从上次截断的 cursor 继续（剩余 4 条一次拉完）。
  const resumed = await store.cache.sync({
    from: [authorId], collection: "posts", cursor: first.cursor, limit: 2,
  });
  assert.equal(resumed.truncated, false);
  assert.equal(resumed.fetched, 4, "resume pulls the remaining records only");
  assert.equal(first.fetched + resumed.fetched, 6);

  const all = await store.cache.queryPage({ collection: "posts" });
  assert.equal(all.records.length, 6);
  assert.deepEqual(all.records.map((r) => r.id).sort(),
    ["r1", "r2", "r3", "r4", "r5", "r6"]);
});
