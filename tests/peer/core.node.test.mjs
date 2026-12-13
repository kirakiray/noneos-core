import test from "node:test";
import assert from "node:assert/strict";

import { PeerCore } from "../../nos/peer/core.js";
import { createIdentity } from "../../nos/peer/identity.js";
import { PeerIdentity } from "../../nos/peer/identity.js";
import { StorageService } from "../../nos/peer/store-local.js";
import { createFakeRelay } from "./helpers/fake-relay.js";
import { MemoryStorage, waitFor } from "./helpers/memory-storage.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

class FakePort {
  constructor() {
    this.messages = [];
    this.onmessage = null;
  }

  // 直连 Core 的测试里，广播进入 messages 队列由测试断言消费；
  // onmessage 仅在需要模拟"端口回发消息给 Core"时使用。
  postMessage(message) {
    this.messages.push(message);
  }

  start() {}

  close() {}

  of(predicate) {
    return this.messages.filter(predicate);
  }
}

const waitForMessage = async (port, predicate, timeout = 5000) => {
  await waitFor(() => port.messages.some(predicate), timeout);
  return port.messages.filter(predicate);
};

/** 拉起一个绑定假中继的 Core，返回 { core, port, identity }。 */
const makeCore = async ({ relay, identity, storage = new MemoryStorage(), account = "test" } = {}) => {
  identity ??= await createIdentity();
  relay.registerIdentity(identity);
  const core = new PeerCore({
    account,
    createTransport: () => relay.createTransport(),
    storage,
    pins: new MemoryStorage(),
  });
  const port = new FakePort();
  const snapshot = await core.connectPort(port, {
    id: 1,
    type: "connect",
    account,
    url: relay.url,
    identity: {
      userId: identity.userId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      card: identity.card?.toJSON?.() ?? null,
    },
  });
  return { core, port, identity, snapshot };
};

test("two cores exchange end-to-end encrypted messages over a fake relay", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  const receipt = await alice.core.send(bob.identity.userId, enc("top-secret"));
  assert.equal(receipt.acked, true);

  const messages = await waitForMessage(
    bob.port,
    (m) => m.type === "message" && m.peerId === alice.identity.userId,
  );

  assert.equal(dec(messages[0].payload), "top-secret");
  assert.equal(messages[0].via, "relay");

  // 双方都广播了 peer-open。
  await waitFor(() =>
    bob.port.of((m) => m.type === "peer-open" && m.peerId === alice.identity.userId).length > 0);
  await waitFor(() =>
    alice.port.of((m) => m.type === "peer-open" && m.peerId === bob.identity.userId).length > 0);
});

test("cards are exchanged and validated when sessions establish", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  await alice.core.send(bob.identity.userId, enc("hi"));
  const cards = await waitForMessage(
    bob.port,
    (m) => m.type === "card" && m.peerId === alice.identity.userId,
  );

  const cardMessage = cards[0];
  assert.equal(cardMessage.card.userId, alice.identity.userId);
  assert.ok(cardMessage.card.signature);
  assert.ok(cardMessage.card.publicKey);
});

test("ping measures end-to-end rtt over the relay", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  const result = await alice.core.ping(bob.identity.userId, { timeout: 2000 });
  assert.ok(Number.isFinite(result.rtt));
  assert.equal(result.transport, "relay");
});

test("store queries are answered once by the account responder", async () => {
  const relay = createFakeRelay();
  const aliceStorage = new MemoryStorage();
  const alice = await makeCore({ relay, storage: aliceStorage });
  const bob = await makeCore({ relay });

  // 作者侧写入（与页面侧 StoreCollection 相同的存储层，注入同一份内存存储）。
  const authorIdentity = new PeerIdentity(alice.identity);
  const service = new StorageService("blog-v1", { identity: authorIdentity, storage: aliceStorage });
  const record = await service.collection("posts").put(
    { title: "第一篇" },
    { id: "first" },
  );
  assert.equal(record.version, 1);

  const query = {
    __noneosStore: 1,
    appId: "blog-v1",
    type: "query",
    requestId: "q1",
    collection: "posts",
    authors: [alice.identity.userId],
    since: 0,
    limit: 10,
  };
  await bob.core.send(alice.identity.userId, JSON.stringify(query));

  const storeMessages = await waitForMessage(
    bob.port,
    (m) => m.type === "message" && (() => {
      try { return JSON.parse(dec(m.payload)).__noneosStore === 1; } catch { return false; }
    })(),
  );
  const response = JSON.parse(dec(storeMessages[0].payload));

  assert.equal(response.type, "records");
  assert.equal(response.records.length, 1);
  assert.equal(response.records[0].payload.title, "第一篇");
  assert.equal(response.records[0].authorId, alice.identity.userId);
});

test("service lookup merges relay answers and honors limit", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });
  const carol = await makeCore({ relay });

  await bob.core.registerServices(["chat-v1"]);
  await carol.core.registerServices(["chat-v1"]);
  await waitFor(() => (relay.servicesSnapshot.get("chat-v1")?.size ?? 0) === 2);

  const found = await alice.core.lookupService("chat-v1", { limit: 10 });
  assert.deepEqual(found.sort(), [bob.identity.userId, carol.identity.userId].sort());

  const limited = await alice.core.lookupService("chat-v1", { limit: 1 });
  assert.equal(limited.length, 1);
});

test("relay reconnects with backoff and sessions survive the drop", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  await alice.core.send(bob.identity.userId, enc("before"));

  // 模拟中继断线：关闭 alice 侧的底层连接（Core 应指数退避重连）。
  const aliceTransport = relay.connections.find(
    (transport) => transport.userId === alice.identity.userId,
  );
  assert.ok(aliceTransport, "alice should have a connected transport");
  aliceTransport.close();

  // 等待 Core 自动重连（默认 500ms 退避）：新 transport 重新完成认证。
  await waitFor(
    () => relay.connections.some(
      (transport) => transport.userId === alice.identity.userId && transport.state === "open",
    ),
    8000,
  );

  // 重连后发送：对端通过密钥轮换续上同一份身份的会话。
  await alice.core.send(bob.identity.userId, enc("after-reconnect"));
  const late = await waitForMessage(
    bob.port,
    (m) => m.type === "message" && dec(m.payload) === "after-reconnect",
    8000,
  );
  assert.equal(late.length, 1);
});
