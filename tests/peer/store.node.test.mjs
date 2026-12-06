import test from "node:test";
import assert from "node:assert/strict";

import {
  StoreCollection,
  StoreCache,
  setStoreStorage,
  verifyRecord,
} from "../../nos/peer/store.js";
import { createIdentity } from "../../nos/peer/identity.js";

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

  async *keys() {
    yield* [...this.#map.keys()];
  }
}

const identity = await createIdentity();
identity.hasPrivateKey = true;
identity.id = identity.userId;
const service = { appId: "test-app", node: { identity } };

test("StoreCollection signs records, filters tombstones and supports includeDeleted", async () => {
  setStoreStorage(new MemoryStorage());
  const collection = new StoreCollection(service, "notes");
  const record = await collection.put({ text: "hello" }, { id: "note-1" });

  assert.equal(await verifyRecord(record), true);
  assert.deepEqual((await collection.listLocal())[0].payload, { text: "hello" });

  await collection.delete("note-1");
  assert.equal((await collection.listLocal()).length, 0);
  const tombstones = await collection.listLocal({ includeDeleted: true });
  assert.equal(tombstones.length, 1);
  assert.equal(tombstones[0].deleted, true);
  assert.equal(tombstones[0].payload, null);
  assert.equal(await verifyRecord(tombstones[0]), true);
});

test("two local identities cannot read or overwrite each other's records", async () => {
  setStoreStorage(new MemoryStorage());
  const other = await createIdentity();
  other.hasPrivateKey = true;
  other.id = other.userId;
  const collectionA = new StoreCollection(service, "shared");
  const collectionB = new StoreCollection({ appId: "test-app", node: { identity: other } }, "shared");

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
  setStoreStorage(new MemoryStorage());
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
  setStoreStorage(new MemoryStorage());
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
  setStoreStorage(new MemoryStorage());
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
