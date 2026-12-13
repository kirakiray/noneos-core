import test from "node:test";
import assert from "node:assert/strict";

import {
  StorageService,
  StoreCache,
  compareFreshness,
  compareRecords,
  isAfterCursor,
  isValidRecordTime,
  recordPayload,
  verifyRecord,
} from "../../nos/peer/store/store-local.js";
import { createIdentity, PeerIdentity } from "../../nos/peer/identity/identity.js";
import { MemoryStorage } from "./helpers/memory-storage.js";

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const makeIdentity = async () => createIdentity().then((raw) => new PeerIdentity(raw));

/** 直接构造一条带签名的记录（绕过 put 的时间戳，便于测试时间边界）。 */
const signRecord = async (identity, overrides = {}) => {
  const record = {
    appId: "app",
    collection: "notes",
    id: overrides.id ?? crypto.randomUUID(),
    authorId: identity.id,
    publicKey: identity.publicKey,
    createdAt: overrides.updatedAt ?? new Date().toISOString(),
    updatedAt: overrides.updatedAt ?? new Date().toISOString(),
    version: overrides.version ?? 1,
    payload: overrides.payload ?? {},
    ...(overrides.deleted ? { deleted: true } : {}),
    ...(overrides.updatedAt ? {} : {}),
  };
  record.signature = await identity.sign(recordPayload(record));
  return record;
};

const makeService = (storage, identity = null) =>
  new StorageService("app", { identity, storage: storage ?? new MemoryStorage() });

test("put is an upsert: same id bumps version and updates payload", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const service = makeService(storage, identity);
  const posts = service.collection("posts");

  const first = await posts.put({ title: "v1" }, { id: "doc" });
  assert.equal(first.version, 1);
  assert.equal(first.createdAt, first.updatedAt);
  await delay(5);

  const second = await posts.put({ title: "v2" }, { id: "doc" });
  assert.equal(second.version, 2);
  assert.equal(second.createdAt, first.createdAt, "createdAt preserved on upsert");
  assert.equal(second.payload.title, "v2");
  assert.equal((await posts.listLocal()).length, 1);
});

test("two local identities cannot read or overwrite each other's records", async () => {
  const storage = new MemoryStorage();
  const alice = await makeIdentity();
  const bob = await makeIdentity();
  const postsA = makeService(storage, alice).collection("shared");
  const postsB = makeService(storage, bob).collection("shared");

  await postsA.put({ owner: "A" }, { id: "same-id" });
  assert.equal(await postsB.getLocal("same-id"), null);
  assert.equal((await postsB.listLocal()).length, 0);
  await assert.rejects(
    postsB.put({ owner: "B" }, { id: "same-id" }),
    /another author/,
  );
  assert.equal((await postsA.getLocal("same-id")).payload.owner, "A");
});

test("delete writes a signed tombstone and listLocal honors includeDeleted", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const posts = makeService(storage, identity).collection("posts");
  await posts.put({ title: "x" }, { id: "x" });
  await posts.put({ title: "y" }, { id: "y" });

  const tombstone = await posts.delete("x");
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.payload, null);
  assert.equal(tombstone.version, 2);

  const live = await posts.listLocal();
  assert.deepEqual(live.map((record) => record.id), ["y"]);
  const all = await posts.listLocal({ includeDeleted: true });
  assert.deepEqual(all.map((record) => record.id).sort(), ["x", "y"]);
});

test("listLocal paginates with a stable cursor (updatedAt DESC, id DESC)", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const posts = makeService(storage, identity).collection("posts");
  for (const id of ["a", "b", "c"]) {
    await posts.put({ id }, { id });
    await delay(5);
  }

  const page1 = await posts.listLocal({ limit: 2 });
  assert.equal(page1.length, 2);
  assert.equal(page1[0].id, "c");
  assert.equal(page1[1].id, "b");

  const page2 = await posts.listLocal({
    limit: 2,
    cursor: { updatedAt: page1[1].updatedAt, id: page1[1].id },
  });
  assert.deepEqual(page2.map((record) => record.id), ["a"]);
});

test("listLocal since filter excludes older records", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const posts = makeService(storage, identity).collection("posts");
  await posts.put({ id: "old" }, { id: "old" });
  await delay(30);
  const cutoff = Date.now();
  await delay(5);
  await posts.put({ id: "new" }, { id: "new" });

  const records = await posts.listLocal({ since: cutoff });
  assert.deepEqual(records.map((record) => record.id), ["new"]);
});

test("records with invalid or far-future timestamps never reach readers", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const service = makeService(storage, identity);
  const posts = service.collection("notes");

  await posts.put({ id: "ok" }, { id: "ok" });
  await storage.setItem("record:app:notes:invalid", {
    appId: "app", collection: "notes", id: "invalid",
    authorId: identity.id, publicKey: identity.publicKey,
    createdAt: "not-a-date", updatedAt: "not-a-date",
    version: 1, payload: {}, signature: "bogus",
  });
  await storage.setItem("record:app:notes:future", {
    appId: "app", collection: "notes", id: "future",
    authorId: identity.id, publicKey: identity.publicKey,
    createdAt: "9999-01-01T00:00:00.000Z", updatedAt: "9999-01-01T00:00:00.000Z",
    version: 1, payload: {}, signature: "bogus",
  });

  assert.equal(isValidRecordTime({ updatedAt: "not-a-date" }), false);
  assert.equal(isValidRecordTime({ updatedAt: "9999-01-01T00:00:00.000Z" }), false);
  const records = await posts.listLocal();
  assert.deepEqual(records.map((record) => record.id), ["ok"]);
});

test("pruneTombstones removes old tombstones and keeps recent ones", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const posts = makeService(storage, identity).collection("posts");
  await posts.put({ id: "old" }, { id: "old" });
  await posts.delete("old");
  await delay(40);
  await posts.put({ id: "fresh" }, { id: "fresh" });
  await posts.delete("fresh");

  // 默认 90 天：两个都保留。
  const result = await posts.pruneTombstones({
    olderThanMs: 90 * 24 * 60 * 60 * 1000,
  });
  assert.equal(result.removed, 0);

  // 只清理 30ms 之前删除的 tombstone：新的保留，旧的移除。
  const aggressive = await posts.pruneTombstones({ olderThanMs: 30 });
  assert.equal(aggressive.removed, 1);
  const remaining = await posts.listLocal({ includeDeleted: true });
  assert.deepEqual(remaining.map((record) => record.id), ["fresh"]);
});

test("cache remember dedupes by freshness (version first, updatedAt second)", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const cache = makeService(storage, identity).cache;

  const v1 = await signRecord(identity, { id: "d", payload: { v: 1 }, version: 1 });
  const v2 = await signRecord(identity, { id: "d", payload: { v: 2 }, version: 2 });
  assert.equal(compareFreshness(v2, v1) > 0, true);

  assert.equal((await cache.remember([v1])).updated, 1);
  assert.equal((await cache.remember([v1])).updated, 0, "same version skipped");
  assert.equal((await cache.remember([v2])).updated, 1, "higher version applied");
  assert.equal((await cache.remember([v1])).updated, 0, "rollback skipped");
});

test("cache queryPage verifies signatures before returning records", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const cache = makeService(storage, identity).cache;

  const good = await signRecord(identity, { id: "good", payload: { ok: true } });
  const tampered = { ...good, id: "evil", payload: { ok: false } };
  await cache.remember([good, tampered]);

  const page = await cache.queryPage({ collection: "notes" });
  assert.deepEqual(page.records.map((record) => record.id), ["good"]);
});

test("cache share + sharedPage applies TTL and author filters", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const service = makeService(storage, identity);
  const cache = service.cache;

  const fresh = await signRecord(identity, { id: "fresh", payload: { ok: 1 } });
  await cache.remember([fresh]);
  const expiredRecord = { ...fresh, id: "expired", cachedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() };
  await cache.remember([expiredRecord]);

  await cache.share({ from: [identity.id], collection: "notes", ttl: 60 * 60 * 1000 });
  const page = await cache.sharedPage({ collection: "notes" });
  assert.deepEqual(page.map((record) => record.id), ["fresh"], "expired cachedAt excluded by TTL");
});

test("cache prune removes by maxAge and caps record count", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const cache = makeService(storage, identity).cache;

  const now = Date.now();
  await cache.remember([
    await signRecord(identity, { id: "old", payload: {} }),
    await signRecord(identity, { id: "recent", payload: {} }),
  ]);

  // remember 会写入当前 cachedAt；此处直接回写以模拟"很久之前缓存"。
  await storage.setItem(
    `cache:app:notes:${identity.id}:old`,
    { appId: "app", collection: "notes", id: "old", authorId: identity.id,
      publicKey: identity.publicKey, createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(), version: 1, payload: {},
      signature: "bogus", cachedAt: new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString() },
  );

  const result = await cache.prune({ maxAgeMs: 30 * 24 * 60 * 60 * 1000, now });
  assert.equal(result.removed, 1);
  assert.equal(await cache.get(identity.id, "notes", "old"), null);
  assert.notEqual(await cache.get(identity.id, "notes", "recent"), null);
});

test("cursor ordering is a total order across authors (same ms, same id)", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const other = await makeIdentity();
  const at = new Date().toISOString();

  const a = await signRecord(identity, { id: "same", payload: {}, updatedAt: at });
  const b = await signRecord(other, { id: "same", payload: {}, updatedAt: at });

  // 全序：同毫秒同 id 时由 authorId ASC 决定先后（与 compareRecords 一致），
  // 游标停在前一条之后必须还能翻到第二条，且两条都不会被重复翻出。
  const [first, second] = [a, b].sort(compareRecords);
  const cursor = { updatedAt: at, id: "same", authorId: first.authorId };
  assert.equal(isAfterCursor(second, cursor), true, "second author must be reachable after the cursor");
  assert.equal(isAfterCursor(first, cursor), false);
});

test("verifyRecord rejects tampered payloads and wrong authors", async () => {
  const storage = new MemoryStorage();
  const identity = await makeIdentity();
  const posts = makeService(storage, identity).collection("posts");
  const record = await posts.put({ title: "t" }, { id: "t" });

  assert.equal(await verifyRecord(record), true);
  assert.equal(await verifyRecord({ ...record, payload: { title: "tampered" } }), false);
  assert.equal(await verifyRecord({ ...record, authorId: "f0" .repeat(0) || "someone" }), false);
});
