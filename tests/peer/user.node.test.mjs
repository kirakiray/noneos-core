import test from "node:test";
import assert from "node:assert/strict";

import { PeerUser, PeerIdentity, PeerProfile, PeerMessage, createIdentity } from "../../nos/peer/index.js";
import { Emitter } from "../../nos/peer/emitter.js";
import { MemoryStorage } from "./helpers/memory-storage.js";

// 注入内存存储：store.open() 绝不能在 Node 测试里打开真实 IndexedDB，
// 否则进程会因存储句柄/未决 Promise 而无法退出。
const makeStorage = () => new MemoryStorage();

/** 模拟 PeerClient：只实现 PeerUser 用到的面。 */
class FakeClient {
  constructor() {
    this.emitter = new Emitter();
    this.sent = [];
    this.registered = [];
    this.closed = false;
  }

  on(type, handler) {
    return this.emitter.on(type, handler);
  }

  async connect({ url }) {
    this.connectedUrl = url;
    return this;
  }

  send(peerId, data, options = {}) {
    this.sent.push({ peerId, data, via: options.via ?? null });
    return Promise.resolve({ seq: this.sent.length, acked: true, attempts: 1 });
  }

  ping() {
    return Promise.resolve({ rtt: 5, transport: "relay" });
  }

  lookupService(appId, { limit } = {}) {
    this.lookups = this.lookups ?? [];
    this.lookups.push({ appId, limit });
    return Promise.resolve(["user-a", "user-b", "user-c"]);
  }

  registerServices(appIds) {
    this.registered.push(appIds);
    return Promise.resolve(appIds);
  }

  setCard(card) {
    this.card = card;
    return Promise.resolve(card);
  }

  relayStats() {
    return Promise.resolve([]);
  }

  probeNow() {
    return Promise.resolve([]);
  }

  disconnectRelay() {
    return Promise.resolve(true);
  }

  reconnectRelay() {
    return Promise.resolve({});
  }

  close() {
    this.closed = true;
  }

  emit(type, payload) {
    this.emitter.emit(type, payload);
  }
}

const makeUser = async (client = new FakeClient()) => {
  const identity = await createIdentity().then(
    (raw) => new PeerIdentity(raw),
  );
  return { user: new PeerUser(identity, { client }), client, identity };
};

test("PeerUser keeps one Peer instance per userId and dispatches events", async () => {
  const identity = await createIdentity().then(
    (raw) => new PeerIdentity(raw),
  );
  const client = new FakeClient();
  const user = new PeerUser(identity, { client });

  const peerA = user.peer("user-a");
  const peerAgain = user.peer("user-a");
  assert.equal(peerA, peerAgain);
  assert.throws(() => user.peer(user.id), /local identity/);

  const received = [];
  peerA.on("message", (message) => received.push(message));
  const userLevel = [];
  user.on("message", (message) => userLevel.push(message));

  client.emit("message", {
    peerId: "user-a",
    payload: new TextEncoder().encode("hello"),
    via: "relay",
  });

  assert.equal(received.length, 1);
  assert.equal(received[0].text, "hello");
  assert.equal(received[0].from, "user-a");
  assert.equal(received[0].to, user.id);
  assert.equal(userLevel.length, 1);

  // 收到消息把 peer 置为 open；peer-close 置为 closed。
  client.emit("peer", { peerId: "user-a", state: "closed", reason: "test" });
  assert.equal(peerA.state, "closed");
});

test("PeerUser send goes through the client and wraps receipts", async () => {
  const identity = await createIdentity().then(
    (raw) => new PeerIdentity(raw),
  );
  const client = new FakeClient();
  const user = new PeerUser(identity, { client });

  const receipt = await user.send("user-b", new TextEncoder().encode("yo"));
  assert.equal(receipt.to, "user-b");
  assert.equal(receipt.acked, true);
  assert.equal(client.sent.length, 1);
});

test("PeerUser service facade forwards to the client with dedupe and self-filter", async () => {
  const identity = await createIdentity().then(
    (raw) => new PeerIdentity(raw),
  );
  const client = new FakeClient();
  const user = new PeerUser(identity, { client });
  user.id; // 触发 getter

  const peers = await user.services.find("chat-v1", { limit: 50 });
  assert.equal(client.lookups[0].limit, 50);
  // fake 返回 user-a/b/c；self 是 identity.userId（不在其中），limit 截断到 50 不生效
  assert.equal(peers.length, 3);

  await user.services.serve("chat-v1");
  assert.deepEqual(client.registered, [["chat-v1"]]);

  const service = user.openApp("blog-v1", { storage: makeStorage() });
  const again = user.openApp("blog-v1", { storage: makeStorage() });
  const viaAlias = user.store.open("blog-v1");
  assert.equal(service, again, "same appId must reuse the same service");
  assert.equal(viaAlias, service, "compat alias must resolve to the same instance");
  assert.equal(service.appId, "blog-v1");
  user.close();
});

// updateCard 会写 nos/storage（IndexedDB），在 Node 测试环境不可用，
// 该路径由浏览器侧验收（session.sb.html / Playwright）覆盖。

test("PeerUser.close tears down services, peers and client", async () => {
  const identity = await createIdentity().then(
    (raw) => new PeerIdentity(raw),
  );
  const client = new FakeClient();
  const user = new PeerUser(identity, { client });

  const peer = user.peer("user-a");
  user.openApp("blog-v1", { storage: makeStorage() });
  user.close();

  assert.equal(client.closed, true);
  assert.equal(peer.state, "closed");
});

test("PeerMessage decodes text and JSON payloads", async () => {
  const identity = await createIdentity().then((raw) => new PeerIdentity(raw));
  const user = new PeerUser(identity, { client: new FakeClient() });
  const message = new PeerMessage({
    from: "user-a",
    to: user.id,
    data: new TextEncoder().encode(JSON.stringify({ type: "hi" })),
  });
  assert.equal(message.json().type, "hi");
  assert.equal(message.text, JSON.stringify({ type: "hi" }));
  assert.ok(message.byteLength > 0);
});

test("PeerUser owns the card while PeerIdentity stays signing-only", async () => {
  const identity = new PeerIdentity(await createIdentity(), "work");
  const profile = PeerProfile.fromIdentity(identity, { storage: makeStorage() });
  const client = new FakeClient();
  client.connected = true;
  const user = new PeerUser(identity, { client, profile });

  assert.equal(user.card, profile.card);
  assert.equal(user.identity.card, undefined);
  await user.updateCard({ name: "林墨", bio: "profile owner" });
  assert.equal(user.card.name, "林墨");
  assert.equal(client.card.name, "林墨");
  assert.equal(user.identity.card, undefined);
  user.close();
});

test("PeerUser.ensure requires an explicit account name", async () => {
  await assert.rejects(PeerUser.ensure(), /account/);
  await assert.rejects(PeerUser.ensure("   "), /account/);
});

test("send with via:relay forces the relay path option through the client", async () => {
  const { user, client } = await makeUser();
  await user.send("user-a", new TextEncoder().encode("x"), { via: "relay" });
  assert.equal(client.sent[0].via, "relay");
  user.close();
});
