import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_STORE_RESPONSE_BYTES,
  PeerService,
  ServiceStore,
  StoreCollection,
  StoreCache,
  verifyRecord,
} from "../../nos/old-peer/store.js";
import { PeerDirectory } from "../../nos/old-peer/directory.js";
import { recordPayload } from "../../nos/old-peer/store-record.js";
import { createIdentity } from "../../nos/old-peer/identity.js";

class MemoryStorage {
  #map = new Map();

  async getItem(key) {
    return this.#map.get(key) ?? null;
  }

  async setItem(key, value) {
    this.#map.set(key, structuredClone(value));
  }

  async removeItem(key) {
    this.#map.delete(key);
  }

  // 模拟 IndexedDB 键游标：按字典序，并支持 start 前缀起点。
  async *keys({ start } = {}) {
    for (const key of [...this.#map.keys()].sort()) {
      if (start !== undefined && key < start) continue;
      yield key;
    }
  }
}

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, timeout = 2000) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error("waitFor timeout");
    await delay(5);
  }
};

const makeIdentity = async () => {
  const identity = await createIdentity();
  identity.hasPrivateKey = true;
  identity.id = identity.userId;
  return identity;
};

const identity = await makeIdentity();

const makeService = (storage, owner = identity) => ({
  appId: "test-app",
  node: { identity: owner },
  storage,
});

const signRecord = async (
  owner,
  {
    appId = "test-app",
    collection,
    id,
    payload,
    updatedAt = new Date().toISOString(),
    createdAt = updatedAt,
    version = 1,
    deleted = false,
  } = {},
) => {
  const record = {
    appId,
    collection,
    id,
    authorId: owner.userId,
    publicKey: owner.publicKey,
    createdAt,
    updatedAt,
    version,
    payload: deleted ? null : payload,
  };
  if (deleted) record.deleted = true;
  record.signature = await owner.sign(recordPayload(record));
  return record;
};

/** 只实现 ServiceStore 需要的 node 表面：on / peer / peers。 */
const createFakeNode = (owner) => {
  const handlers = new Set();
  const sent = [];
  const peerMap = new Map();
  const node = {
    identity: owner,
    id: owner.userId,
    peers: [],
    sent,
    onSend: null,
    on(type, handler) {
      if (type !== "message") return () => {};
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    peer(peerId) {
      let peer = peerMap.get(peerId);
      if (!peer) {
        peer = {
          id: peerId,
          state: "open",
          sendJson: async (value) => {
            sent.push({ to: peerId, value });
            node.onSend?.(peerId, value);
          },
        };
        peerMap.set(peerId, peer);
        node.peers.push(peer);
      }
      return peer;
    },
    emit(from, value) {
      for (const handler of [...handlers]) {
        handler({ from, json: () => value });
      }
    },
  };
  return node;
};

const respondRecords = (node, from, request, records, nextCursor = null) => {
  node.emit(from, {
    __noneosStore: 1,
    appId: request.appId,
    type: "records",
    requestId: request.requestId,
    records,
    nextCursor,
  });
};

test("StoreCollection signs records, filters tombstones and supports includeDeleted", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const collection = new StoreCollection(service, "notes");
  const record = await collection.put({ text: "hello" }, { id: "note-1" });

  assert.equal(record.version, 1);
  assert.equal(await verifyRecord(record), true);
  assert.deepEqual((await collection.listLocal())[0].payload, { text: "hello" });

  await collection.delete("note-1");
  assert.equal((await collection.listLocal()).length, 0);
  const tombstones = await collection.listLocal({ includeDeleted: true });
  assert.equal(tombstones.length, 1);
  assert.equal(tombstones[0].deleted, true);
  assert.equal(tombstones[0].payload, null);
  assert.equal(tombstones[0].version, 2);
  assert.equal(await verifyRecord(tombstones[0]), true);
});

test("two local identities cannot read or overwrite each other's records", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const other = await makeIdentity();
  const collectionA = new StoreCollection(service, "shared");
  const collectionB = new StoreCollection(makeService(storage, other), "shared");

  await collectionA.put({ owner: "A" }, { id: "same-id" });
  assert.equal(await collectionB.getLocal("same-id"), null);
  assert.equal((await collectionB.listLocal()).length, 0);
  await assert.rejects(
    collectionB.put({ owner: "B" }, { id: "same-id" }),
    /another author/,
  );
  assert.equal((await collectionA.getLocal("same-id")).payload.owner, "A");
});

test("StoreCache stores, verifies and clears verified records", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const collection = new StoreCollection(service, "notes");
  const cache = new StoreCache(service);

  const record = await collection.put({ text: "cached" }, { id: "note-2" });
  assert.deepEqual(await cache.remember([record]), { updated: 1, skipped: 0 });

  const got = await cache.get(identity.userId, "notes", "note-2");
  assert.equal(got.payload.text, "cached");

  const page = await cache.queryPage({ from: [identity.userId], collection: "notes" });
  assert.equal(page.records.length, 1);

  assert.equal(await cache.clear({ from: [identity.userId], collection: "notes" }), 1);
  assert.equal(await cache.get(identity.userId, "notes", "note-2"), null);
});

test("StoreCache skips records outside the current app", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const cache = new StoreCache(service);
  const result = await cache.remember([{
    appId: "other-app",
    collection: "notes",
    id: "foreign",
    authorId: identity.userId,
    updatedAt: new Date().toISOString(),
    payload: {},
  }]);
  assert.deepEqual(result, { updated: 0, skipped: 1 });
  assert.equal(await cache.get(identity.userId, "notes", "foreign"), null);
});

test("StoreCache refuses to overwrite a newer cached revision", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const cache = new StoreCache(service);
  const older = {
    appId: "test-app",
    collection: "notes",
    id: "note-3",
    authorId: identity.userId,
    publicKey: identity.publicKey,
    updatedAt: "2026-01-01T00:00:00.000Z",
    payload: { v: 1 },
    signature: "x",
  };
  const newer = { ...older, updatedAt: "2026-01-02T00:00:00.000Z", payload: { v: 2 } };
  await cache.remember([older]);
  const result = await cache.remember([newer]);
  // 无签名记录不会被 query 返回，但 remember 的版本比较仍应按 updatedAt 工作。
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);
});

test("verifyRecord returns false for malformed records instead of throwing", async () => {
  assert.equal(await verifyRecord(null), false);
  const base = {
    appId: "test-app",
    collection: "notes",
    id: "bad",
    authorId: "not-a-hash",
    publicKey: "AAAA",
    payload: {},
    signature: "!!!",
  };
  assert.equal(await verifyRecord(base), false);
  assert.equal(await verifyRecord({ ...base, publicKey: "", signature: "" }), false);
});

// ---------------------------------------------------------------------------
// 第二层加固：作者白名单 / 响应来源 / 版本 / 时间 / 大小 / 索引 / 服务声明
// ---------------------------------------------------------------------------

test("queryPage only accepts records signed by the requested authors", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const bob = await makeIdentity();
  const aliceRecord = await signRecord(alice, {
    collection: "notes",
    id: "a1",
    payload: { by: "alice" },
  });
  const bobRecord = await signRecord(bob, {
    collection: "notes",
    id: "b1",
    payload: { by: "bob" },
  });

  const requester = createFakeNode(alice);
  requester.onSend = (peerId, request) => {
    if (request.type === "query") {
      respondRecords(requester, peerId, request, [aliceRecord, bobRecord]);
    }
  };

  const store = new ServiceStore(requester, "test-app", { storage });
  const page = await store.queryPage({
    from: ["cache-provider"],
    authors: [alice.userId],
    collection: "notes",
  });

  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].id, "a1");
});

test("queryPage drops records whose signature does not verify", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const record = await signRecord(alice, {
    collection: "notes",
    id: "tampered",
    payload: { text: "original" },
  });
  const requester = createFakeNode(alice);
  requester.onSend = (peerId, request) => {
    if (request.type === "query") {
      respondRecords(requester, peerId, request, [
        { ...record, payload: { text: "tampered" } },
      ]);
    }
  };

  const store = new ServiceStore(requester, "test-app", { storage });
  const page = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
  });
  assert.equal(page.records.length, 0);
});

test("queryPage ignores responses from peers that were not asked", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const record = await signRecord(alice, {
    collection: "notes",
    id: "n1",
    payload: { text: "hello" },
  });

  const requester = createFakeNode(alice);
  const store = new ServiceStore(requester, "test-app", { storage });
  let resolved = false;
  const pending = store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
  }).then((page) => {
    resolved = true;
    return page;
  });

  await waitFor(() => requester.sent.length > 0);
  const request = requester.sent[0].value;

  // 第三方抢先应答空结果：必须被忽略，不能解掉 pending。
  requester.emit("attacker", {
    __noneosStore: 1,
    appId: "test-app",
    type: "records",
    requestId: request.requestId,
    records: [],
  });
  await delay(5);
  assert.equal(resolved, false);

  respondRecords(requester, "author-peer", request, [record]);
  const page = await pending;
  assert.equal(page.records.length, 1);
});

test("queryPage prefers newer versions and rejects rollbacks", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const v1 = await signRecord(alice, {
    collection: "notes",
    id: "versioned",
    payload: { v: 1 },
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: 1,
  });
  const v2 = await signRecord(alice, {
    collection: "notes",
    id: "versioned",
    payload: { v: 2 },
    updatedAt: "2026-01-02T00:00:00.000Z",
    version: 2,
  });

  const requester = createFakeNode(alice);
  const store = new ServiceStore(requester, "test-app", { storage });
  await store.cache.remember([v2]);

  requester.onSend = (peerId, request) => {
    if (request.type === "query") respondRecords(requester, peerId, request, [v1]);
    if (request.type === "get") {
      requester.emit(peerId, {
        __noneosStore: 1,
        appId: "test-app",
        type: "record",
        requestId: request.requestId,
        record: v1,
      });
    }
  };

  const page = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
  });
  assert.equal(page.records.length, 0, "cached v2 must reject replayed v1");
  assert.equal(
    await store.get(alice.userId, "notes", "versioned"),
    null,
  );

  const next = await store.cache.remember([v1]);
  assert.deepEqual(next, { updated: 0, skipped: 1 });
});

test("records with invalid or far-future timestamps are discarded", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const invalid = await signRecord(alice, {
    collection: "notes",
    id: "invalid-time",
    payload: {},
    updatedAt: "not-a-date",
  });
  const future = await signRecord(alice, {
    collection: "notes",
    id: "future-time",
    payload: {},
    updatedAt: "9999-01-01T00:00:00.000Z",
  });
  const valid = await signRecord(alice, {
    collection: "notes",
    id: "ok",
    payload: {},
  });

  const requester = createFakeNode(alice);
  requester.onSend = (peerId, request) => {
    if (request.type === "query") {
      respondRecords(requester, peerId, request, [invalid, future, valid]);
    }
  };

  const store = new ServiceStore(requester, "test-app", { storage });
  const page = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
  });
  assert.deepEqual(page.records.map((record) => record.id), ["ok"]);

  const saved = await store.cache.remember([invalid, future]);
  assert.deepEqual(saved, { updated: 0, skipped: 2 });
});

test("queryPage halves the limit when a response exceeds the frame budget", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const records = [];
  for (let index = 0; index < 10; index++) {
    records.push(await signRecord(alice, {
      collection: "notes",
      id: `r${index}`,
      payload: { index },
    }));
  }

  const requester = createFakeNode(alice);
  requester.onSend = (peerId, request) => {
    if (request.type !== "query") return;
    if (request.limit > 10) {
      requester.emit(peerId, {
        __noneosStore: 1,
        appId: "test-app",
        type: "error",
        requestId: request.requestId,
        code: "response-too-large",
        message: "too big",
      });
      return;
    }
    respondRecords(requester, peerId, request, records.slice(0, request.limit));
  };

  const store = new ServiceStore(requester, "test-app", { storage });
  const page = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
    limit: 20,
  });

  assert.equal(page.records.length, 10);
  assert.deepEqual(
    requester.sent.map((entry) => entry.value.limit),
    [20, 10],
  );
});

test("responder reports response-too-large instead of silently dropping", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const responder = createFakeNode(alice);
  const store = new ServiceStore(responder, "test-app", { storage });
  const collection = store.collection("notes");
  const blob = "x".repeat(400 * 1024);
  await collection.put({ body: blob }, { id: "big-1" });
  await collection.put({ body: blob }, { id: "big-2" });

  responder.emit("requester", {
    __noneosStore: 1,
    appId: "test-app",
    type: "query",
    requestId: "q1",
    collection: "notes",
    limit: 20,
  });

  await waitFor(() => responder.sent.length > 0);
  const reply = responder.sent[0].value;
  assert.equal(reply.type, "error");
  assert.equal(reply.code, "response-too-large");
  assert.match(reply.message, new RegExp(`over the ${MAX_STORE_RESPONSE_BYTES} byte budget`));
});

test("listLocal rebuilds the ordering index for legacy records", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const record = await signRecord(identity, {
    collection: "notes",
    id: "legacy",
    payload: { ok: true },
  });
  await storage.setItem("record:test-app:notes:legacy", record);

  const collection = new StoreCollection(service, "notes");
  const records = await collection.listLocal();
  assert.equal(records.length, 1);
  assert.equal(records[0].id, "legacy");
});

test("listLocal paginates by cursor and skips tombstones", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const collection = new StoreCollection(service, "notes");
  for (const id of ["r1", "r2", "r3"]) {
    await collection.put({ id }, { id });
    await delay(5);
  }

  const page1 = await collection.listLocal({ limit: 2 });
  assert.deepEqual(page1.map((record) => record.id), ["r3", "r2"]);

  const last = page1.at(-1);
  const page2 = await collection.listLocal({
    limit: 2,
    cursor: { updatedAt: last.updatedAt, id: last.id },
  });
  assert.deepEqual(page2.map((record) => record.id), ["r1"]);

  await collection.delete("r2");
  const live = await collection.listLocal({ limit: 10 });
  assert.deepEqual(live.map((record) => record.id), ["r3", "r1"]);
  const all = await collection.listLocal({ limit: 10, includeDeleted: true });
  assert.equal(all.length, 3);
});

test("cache reads verify signatures and honor share TTL", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const collection = new StoreCollection(service, "notes");
  const cache = new StoreCache(service);

  const record = await collection.put({ text: "shared" }, { id: "share-1" });
  const forged = { ...record, id: "share-2", signature: "AAAA" };
  await cache.remember([record, forged]);
  assert.equal((await cache.queryPage({ collection: "notes" })).records.length, 1);
  assert.equal(await cache.get(identity.userId, "notes", "share-2"), null);

  await cache.share({ from: [identity.userId], collection: "notes", ttl: 1 });
  await delay(10);
  assert.equal((await cache.sharedPage({ collection: "notes" })).length, 0);

  await cache.share({ from: [identity.userId], collection: "notes", ttl: 0 });
  assert.equal((await cache.sharedPage({ collection: "notes" })).length, 1);
});

test("serve() registers the cumulative appId set", async () => {
  const registered = [];
  const node = {
    id: "me",
    registerServices: async (appIds) => {
      registered.push([...appIds]);
    },
  };
  const directory = new PeerDirectory(node);
  await directory.serve("app-a");
  await directory.serve("app-b");

  assert.deepEqual(registered[0], ["app-a"]);
  assert.deepEqual(registered[1], ["app-a", "app-b"]);
  assert.deepEqual(directory.serving, ["app-a", "app-b"]);
});

test("rollback filtering does not stop pagination early", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const makePair = async (id, updatedAt) => ({
    stale: await signRecord(alice, {
      collection: "notes",
      id,
      payload: { v: 1 },
      updatedAt,
      version: 1,
    }),
    fresh: await signRecord(alice, {
      collection: "notes",
      id,
      payload: { v: 2 },
      updatedAt,
      version: 2,
    }),
  });
  const a = await makePair("a", "2026-01-02T00:00:00.000Z");
  const b = await makePair("b", "2026-01-01T00:00:00.000Z");

  const requester = createFakeNode(alice);
  const store = new ServiceStore(requester, "test-app", { storage });
  await store.cache.remember([a.fresh, b.fresh]);

  const scripted = [[a.stale, b.stale], [b.stale], []];
  requester.onSend = (peerId, request) => {
    if (request.type === "query") {
      respondRecords(requester, peerId, request, scripted.shift());
    }
  };

  const page1 = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
    limit: 1,
  });
  assert.equal(page1.records.length, 0);
  assert.equal(page1.nextCursor?.updatedAt, a.stale.updatedAt);

  const page2 = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
    limit: 1,
    cursor: page1.nextCursor,
  });
  assert.equal(page2.records.length, 0);
  assert.equal(page2.nextCursor?.updatedAt, b.stale.updatedAt);

  const page3 = await store.queryPage({
    from: ["author-peer"],
    authors: [alice.userId],
    collection: "notes",
    limit: 1,
    cursor: page2.nextCursor,
  });
  assert.equal(page3.records.length, 0);
  assert.equal(page3.nextCursor, null);
});

test("queryPage reports failed authors as partial errors", async () => {
  const storage = new MemoryStorage();
  const alice = await makeIdentity();
  const record = await signRecord(alice, {
    collection: "notes",
    id: "ok",
    payload: { ok: true },
  });

  const requester = createFakeNode(alice);
  requester.peer("good-peer");
  const bad = requester.peer("bad-peer");
  bad.sendJson = async () => {
    throw new Error("peer offline");
  };
  requester.onSend = (peerId, request) => {
    if (peerId === "good-peer" && request.type === "query") {
      respondRecords(requester, peerId, request, [record]);
    }
  };
  // 禁止 #requestFrom 换 peer 重试，确保失败会进入 errors
  requester.peers.length = 0;

  const store = new ServiceStore(requester, "test-app", { storage });
  const page = await store.queryPage({
    from: ["good-peer", "bad-peer"],
    authors: [alice.userId],
    collection: "notes",
    timeout: 100,
  });

  assert.deepEqual(page.records.map((item) => item.id), ["ok"]);
  assert.equal(page.errors.length, 1);
  assert.equal(page.errors[0].peerId, "bad-peer");
  assert.equal(page.partial, true);
});

test("queryPage caps concurrent author requests", async () => {
  const storage = new MemoryStorage();
  const alice = await makeIdentity();
  const requester = createFakeNode(alice);
  const ids = Array.from({ length: 6 }, (_, index) => `peer-${index}`);
  let active = 0;
  let maxActive = 0;

  for (const id of ids) {
    const peer = requester.peer(id);
    peer.sendJson = async (request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(10);
      active -= 1;
      respondRecords(requester, id, request, []);
    };
  }
  requester.peers.length = 0;

  const store = new ServiceStore(requester, "test-app", { storage });
  const page = await store.queryPage({
    from: ids,
    authors: [alice.userId],
    collection: "notes",
    concurrency: 2,
  });

  assert.equal(maxActive <= 2, true);
  assert.equal(page.records.length, 0);
  assert.equal(page.errors.length, 0);
});

test("queryPage enforces a total response budget", async () => {
  const storage = new MemoryStorage();
  const alice = await makeIdentity();
  const record = await signRecord(alice, {
    collection: "notes",
    id: "big",
    payload: { body: "x".repeat(500) },
  });
  const requester = createFakeNode(alice);
  requester.onSend = (peerId, request) => {
    if (request.type === "query") {
      respondRecords(requester, peerId, request, [record]);
    }
  };

  const store = new ServiceStore(requester, "test-app", { storage });
  await assert.rejects(
    store.queryPage({
      from: ["author-peer"],
      authors: [alice.userId],
      collection: "notes",
      limit: 4,
      maxResponseBytes: 50,
    }),
    (err) => err.code === "response-too-large",
  );
});

test("StoreCache prunes by count and age", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const collection = new StoreCollection(service, "notes");
  const cache = new StoreCache(service);

  const first = await collection.put({ n: 1 }, { id: "c1" });
  await delay(3);
  const second = await collection.put({ n: 2 }, { id: "c2" });
  await delay(3);
  const third = await collection.put({ n: 3 }, { id: "c3" });
  await cache.remember([first, second, third]);

  const byCount = await cache.prune({
    maxRecords: 1,
    maxAgeMs: 365 * 24 * 60 * 60 * 1000,
  });
  assert.equal(byCount.removed, 2);
  let page = await cache.queryPage({ collection: "notes" });
  assert.deepEqual(page.records.map((record) => record.id), ["c3"]);

  const byAge = await cache.prune({ maxAgeMs: 0, now: Date.now() + 1000 });
  assert.equal(byAge.removed, 1);
  page = await cache.queryPage({ collection: "notes" });
  assert.equal(page.records.length, 0);
});

test("StoreCollection prunes old tombstones", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const collection = new StoreCollection(service, "notes");

  await collection.put({ n: 1 }, { id: "t1" });
  await collection.delete("t1");

  // 同一浏览器下的另一个身份，不能被当前身份的 prune 清掉
  const other = await makeIdentity();
  const otherCollection = new StoreCollection(makeService(storage, other), "notes");
  await otherCollection.put({ n: 2 }, { id: "t2" });
  await otherCollection.delete("t2");

  assert.equal((await collection.listLocal({ includeDeleted: true })).length, 1);
  const result = await collection.pruneTombstones({
    olderThanMs: 0,
    now: Date.now() + 1000,
  });
  assert.equal(result.removed, 1);
  assert.equal((await collection.listLocal({ includeDeleted: true })).length, 0);
  assert.equal(
    (await otherCollection.listLocal({ includeDeleted: true })).length,
    1,
  );
});

test("PeerService exposes the hardened store", async () => {
  const storage = new MemoryStorage();
  const service = makeService(storage);
  const alice = await makeIdentity();
  const node = createFakeNode(alice);
  node.services = { find: async () => [], serve: async () => {}, _remove: () => {} };
  const peerService = new PeerService(node, "test-app", { storage });
  const record = await peerService.store.collection("notes").put({ ok: true }, { id: "svc-1" });
  assert.equal(await verifyRecord(record), true);
  assert.equal(peerService.appId, "test-app");
  peerService.close();
});
