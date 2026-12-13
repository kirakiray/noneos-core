import test from "node:test";
import assert from "node:assert/strict";

import { PeerCore } from "../../nos/peer/core.js";
import { createIdentity } from "../../nos/peer/identity/identity.js";
import { PeerIdentity } from "../../nos/peer/identity/identity.js";
import { StorageService } from "../../nos/peer/store/store-local.js";
import { createFakeRelay } from "./helpers/fake-relay.js";
import { MemoryStorage, waitFor } from "./helpers/memory-storage.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

class FakePort {
  constructor() {
    this.messages = [];
    this.onmessage = null;
    // 可选：模拟 leader 标签页对 Core 广播消息的反应（见 wireFakeLeader）。
    this.onCoreMessage = null;
  }

  // 直连 Core 的测试里，广播进入 messages 队列由测试断言消费；
  // onmessage 仅在需要模拟"端口回发消息给 Core"时使用。
  postMessage(message) {
    this.messages.push(message);
    this.onCoreMessage?.(message);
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
const makeCore = async ({
  relay,
  identity,
  storage = new MemoryStorage(),
  account = "test",
  connectOptions = {},
  rtcTimeout = 10000,
} = {}) => {
  identity ??= await createIdentity();
  relay.registerIdentity(identity);
  const core = new PeerCore({
    account,
    createTransport: () => relay.createTransport(),
    storage,
    pins: new MemoryStorage(),
    rtcTimeout,
  });
  const port = new FakePort();
  const snapshot = await core.connectPort(port, {
    id: 1,
    type: "connect",
    account,
    url: relay.url,
    ...connectOptions,
    identity: {
      userId: identity.userId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      card: identity.card?.toJSON?.() ?? null,
    },
  });
  return { core, port, identity, snapshot };
};

/** 测试结束必须关闭 Core：停掉探测定时器、重连退避与会话心跳。 */
const closeCores = (...holders) => {
  for (const holder of holders) {
    try {
      holder.core?.close();
    } catch {
      // ignore
    }
  }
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
  closeCores(alice, bob);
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
  closeCores(alice, bob);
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
  closeCores(alice, bob, carol);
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
  closeCores(alice, bob);
});

/**
 * 模拟 leader 标签页：rtc-open 立即回 connected，rtc-frame 交叉转发。
 * 方向约定（与真实 RtcLeader 一致）：
 * - Core→leader 走 port.postMessage，onCoreMessage 观察；
 * - leader→Core（回复/转发帧）必须走 port.onmessage；
 * - peerId 永远是"本核心视角的远端"：rtc-open/state 原样沿用；
 *   转发帧到对端核心时要重写为对端视角的远端，即本 leader 的 localId。
 */
const wireFakeLeader = (port, name, localId, otherPort) => {
  port.onCoreMessage = (m) => {
    if (m.type === "rtc-open") {
      setTimeout(() => port.onmessage?.({ data: { type: "rtc-state", peerId: m.peerId, state: "connected" } }), 20);
    }
    if (m.type === "rtc-frame") {
      setTimeout(() => otherPort?.onmessage?.({ data: {
        type: "rtc-frame",
        peerId: localId,
        frame: m.frame,
      } }), 5);
    }
  };
};

test("relay switch with candidates keeps the session alive (no peer-close)", async () => {
  // 两条 Relay 必须使用不同 URL：Core 以规范化 URL 为键管理连接。
  const relay1 = createFakeRelay({ url: "ws://fake-relay-a.test" });
  const relay2 = createFakeRelay({ url: "ws://fake-relay-b.test" });
  const alice = await makeCore({ relay: relay1, identity: await createIdentity() });
  const bob = await makeCore({ relay: relay1, identity: await createIdentity() });
  // 双方再各接一条 relay2
  await alice.core.ensureRelay(relay2.url);
  await bob.core.ensureRelay(relay2.url);
  relay2.registerIdentity(alice.identity);
  relay2.registerIdentity(bob.identity);

  await alice.core.send(bob.identity.userId, enc("on-both"));

  // 关掉 alice 在 relay1 上的连接：有候选链路时会话必须存活（立即切主链路）。
  const deadTransport = relay1.connections.find(
    (transport) => transport.userId === alice.identity.userId,
  );
  deadTransport.close();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const peerCloses = alice.port.of(
    (m) => m.type === "peer-close" && m.peerId === bob.identity.userId,
  );
  assert.equal(peerCloses.length, 0, "session must survive when candidates remain");

  const received = bob.port.of(
    (m) => m.type === "message" && dec(m.payload) === "via-relay2",
  );
  assert.equal(received.length, 0);
  await alice.core.send(bob.identity.userId, enc("via-relay2"));
  await waitFor(() =>
    bob.port.of((m) => m.type === "message" && dec(m.payload) === "via-relay2").length > 0);
  closeCores(alice, bob);
});

test("relay close without candidates closes the session immediately", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  await alice.core.send(bob.identity.userId, enc("x"));

  const deadTransport = relay.connections.find(
    (transport) => transport.userId === alice.identity.userId,
  );
  deadTransport.close();

  // 单 Relay 且无 RTC：会话必须立即关闭并广播 peer-close，而不是等心跳超时。
  const closes = await waitForMessage(
    alice.port,
    (m) => m.type === "peer-close" && m.peerId === bob.identity.userId,
    3000,
  );
  assert.equal(closes.length, 1);
  closeCores(alice, bob);
});

test("leader switch detaches rtc proxies and keeps the session on relay", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });
  wireFakeLeader(alice.port, "A", alice.identity.userId, bob.port);
  wireFakeLeader(bob.port, "B", bob.identity.userId, alice.port);

  await alice.core.send(bob.identity.userId, enc("before-swap"));
  // RTC 已申请并完成 attach（fake leader 回复 connected）。
  await waitFor(() => alice.port.of((m) => m.type === "rtc-open").length > 0);

  const secondPort = new FakePort();
  alice.core.addPort(secondPort);
  wireFakeLeader(secondPort, "A2", alice.identity.userId, bob.port);
  alice.core.removePort(alice.port);

  // 关键断言（用户报告的问题 2）：旧 leader 撤离时 Core 必须主动撤掉
  // RTC 代理——ping 应报告 transport 回到 relay，而不是卡在失效代理上。
  const ping = await alice.core.ping(bob.identity.userId, { timeout: 2000 });
  assert.equal(ping.transport, "relay");

  // 会话仍然健康：消息继续可达。
  await alice.core.send(bob.identity.userId, enc("after-swap"));
  await waitFor(() =>
    bob.port.of((m) => m.type === "message" && dec(m.payload) === "after-swap").length > 0);
  closeCores(alice, bob);
});

/* ------------------------- P1/P2 回归：退避/seq/RTC/重建 ------------------------- */

const failingTransport = () => ({
  state: "connecting",
  connect: () => Promise.reject(new Error("relay down")),
  onMessage: () => () => {},
  onText: () => () => {},
  onClose: () => () => {},
  send: async () => {},
  close: () => {},
});

test("reconnect backoff keeps retrying until the relay recovers", async () => {
  const relay = createFakeRelay();
  let factoryCalls = 0;
  let failNext = 0;
  const baseCreate = relay.createTransport.bind(relay);
  relay.createTransport = () => {
    factoryCalls += 1;
    if (failNext > 0) {
      failNext -= 1;
      return failingTransport();
    }
    return baseCreate();
  };

  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });
  await alice.core.send(bob.identity.userId, enc("established"));

  // 之后的两次重连尝试都失败：退避链必须继续，第三次成功。
  failNext = 2;
  const deadTransport = relay.connections.find(
    (transport) => transport.userId === alice.identity.userId,
  );
  deadTransport.close();

  await waitFor(
    () => relay.connections.some(
      (transport) => transport.userId === alice.identity.userId && transport.state === "open",
    ),
    10000,
  );
  // 初始 1 次 + 至少 3 次重连尝试：证明退避链没有在第一次失败后断掉。
  assert.ok(
    factoryCalls >= 4,
    `expected at least 4 transport factory calls, got ${factoryCalls}`,
  );

  const received = bob.port.of(
    (m) => m.type === "message" && dec(m.payload) === "recovered",
  );
  assert.equal(received.length, 0);
  await alice.core.send(bob.identity.userId, enc("recovered"));
  await waitFor(() =>
    bob.port.of((m) => m.type === "message" && dec(m.payload) === "recovered").length > 0);
  closeCores(alice, bob);
});

test("broadcasts carry the real session seq", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  // 注意：会话建立时卡片交换会占用一个 seq（发送方先发业务消息时业务帧
  // 可能拿 seq=1、卡片拿 seq=2），所以这里只断言语义契约：广播带的
  // seq 必须是真实的会话序号且严格递增，而不是固定值。
  await alice.core.send(bob.identity.userId, enc("m1"));
  await alice.core.send(bob.identity.userId, enc("m2"));
  await alice.core.send(bob.identity.userId, enc("m3"));

  await waitForMessage(
    bob.port,
    (m) => m.type === "message" && dec(m.payload) === "m3",
  );
  const entries = bob.port.of((m) => m.type === "message");
  assert.equal(entries.length, 3);
  const seqs = entries.map((m) => m.seq);
  for (const seq of seqs) {
    assert.ok(Number.isInteger(seq) && seq >= 1, `seq must be a real session seq, got ${seq}`);
  }
  for (let index = 1; index < seqs.length; index++) {
    assert.ok(seqs[index] > seqs[index - 1], `seqs must strictly increase: ${seqs}`);
  }
  closeCores(alice, bob);
});

test("rtc auto-upgrade can be disabled per connect and re-enabled per peer", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay, connectOptions: { rtc: false } });

  await alice.core.send(bob.identity.userId, enc("no-rtc"));

  // bob 的 core 关闭了自动升级：不得出现 rtc-open。
  const rtcOpens = bob.port.of((m) => m.type === "rtc-open");
  assert.equal(rtcOpens.length, 0, "rtc:false must suppress auto rtc-open");

  // 显式 requestRtc 仍然可用。
  bob.core.requestRtc(alice.identity.userId);
  await waitFor(() => bob.port.of((m) => m.type === "rtc-open").length > 0);
  closeCores(alice, bob);
});

test("dropRelay simulates an unexpected drop and auto-reconnects", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });
  await alice.core.send(bob.identity.userId, enc("x"));

  assert.equal(await alice.core.dropRelay(relay.url), true);
  // 自动重连恢复后消息可达（区别于 disconnectRelay 的永久关闭）。
  await waitFor(
    () => relay.connections.some(
      (transport) => transport.userId === alice.identity.userId && transport.state === "open",
    ),
    8000,
  );
  await alice.core.send(bob.identity.userId, enc("after-drop"));
  await waitFor(() =>
    bob.port.of((m) => m.type === "message" && dec(m.payload) === "after-drop").length > 0);
  closeCores(alice, bob);
});

test("every registered port on the receiver receives message broadcasts", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  // 消息广播发生在接收方 Core：bob 的所有标签页端口都应收到。
  const secondTab = new FakePort();
  bob.core.addPort(secondTab);

  await alice.core.send(bob.identity.userId, enc("fanout"));

  await waitForMessage(bob.port, (m) => m.type === "message" && dec(m.payload) === "fanout");
  await waitForMessage(secondTab, (m) => m.type === "message" && dec(m.payload) === "fanout");
  closeCores(alice, bob);
});

test("client rebuilds the local core after core death on pageshow (bfcache)", async () => {
  const relay = createFakeRelay();
  const identity = await createIdentity();
  relay.registerIdentity(identity);

  const { PeerClient } = await import("../../nos/peer/client.js");
  const events = new EventTarget();
  const client = new PeerClient({
    account: "t",
    forceLocal: true,
    eventTarget: events,
    coreOptions: {
      createTransport: () => relay.createTransport(),
      storage: new MemoryStorage(),
      pins: new MemoryStorage(),
    },
  });
  await client.connect({ url: relay.url, identity });
  assert.equal(client.userId, identity.userId);

  // 模拟 Worker 死亡（bfcache 场景：hub-close 后端口失效）
  client.core.close();

  // pageshow 探活：closed Core 的 state 必须失败，从而触发重建路径。
  // 等待"snapshot 恢复可用"——重建期间 client 处于短暂不可用状态。
  events.dispatchEvent(new Event("pageshow"));
  await waitFor(async () => {
    try {
      const snapshot = await client.snapshot();
      return snapshot.userId === identity.userId;
    } catch {
      return false;
    }
  }, 5000);

  // 重建后 Relay 重新可用
  const snapshot = await client.snapshot();
  assert.ok(snapshot.relays.some((item) => item.state === "open" || item.state === "connecting"));
  client.close();
});

/* ------------------- 代际隔离 / RTC pending / reRequestAll ------------------- */

test("stale transport close events cannot kill the current connection", async () => {
  // 双 Relay：断开 relay1 后会话仍有候选（relay2），此时 relay1 旧 transport
  // 的 close 事件迟到到达，不得误关会话或误删 relay2 的链路。
  const relay1 = createFakeRelay({ url: "ws://fake-relay-a.test" });
  const relay2 = createFakeRelay({ url: "ws://fake-relay-b.test" });
  const deferred = [];
  const wrapDeferred = (relay) => {
    const baseCreate = relay.createTransport.bind(relay);
    relay.createTransport = () => {
      const transport = baseCreate();
      const realClose = transport.close.bind(transport);
      transport.close = () => {
        deferred.push(realClose);
      };
      return transport;
    };
  };
  wrapDeferred(relay1);
  wrapDeferred(relay2);

  const alice = await makeCore({ relay: relay1 });
  const bob = await makeCore({ relay: relay1 });
  await alice.core.ensureRelay(relay2.url);
  await bob.core.ensureRelay(relay2.url);
  relay2.registerIdentity(alice.identity);
  relay2.registerIdentity(bob.identity);

  await alice.core.send(bob.identity.userId, enc("before"));

  // 意外断开 relay1（延迟 close）→ Core 切主链路到 relay2
  const before = deferred.length;
  assert.equal(await alice.core.dropRelay(relay1.url), true);
  await waitFor(() => deferred.length > before, 3000);

  // 旧 transport 的 close 事件此刻迟到到达——不得误关会话
  for (const fire of deferred.splice(0)) fire();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const closes = alice.port.of(
    (m) => m.type === "peer-close" && m.peerId === bob.identity.userId,
  );
  assert.equal(closes.length, 0, "stale close must not close the live session");

  await alice.core.send(bob.identity.userId, enc("still-alive"));
  await waitFor(() =>
    bob.port.of((m) => m.type === "message" && dec(m.payload) === "still-alive").length > 0);
  closeCores(alice, bob);
});

test("leader switch rebuilds rtc without any send (reRequestAll)", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  wireFakeLeader(alice.port, "A", alice.identity.userId, bob.port);
  wireFakeLeader(bob.port, "B", bob.identity.userId, alice.port);

  await alice.core.send(bob.identity.userId, enc("before-swap"));

  const secondPort = new FakePort();
  alice.core.addPort(secondPort);
  wireFakeLeader(secondPort, "A2", alice.identity.userId, bob.port);
  alice.core.removePort(alice.port);

  // 关键断言：切换后不经过任何 send，新 leader 就应收到 rtc-open
  // （#requested 记录了会话建立时的申请意图，reRequestAll 依赖它）。
  await waitFor(() => secondPort.of((m) => m.type === "rtc-open").length > 0, 3000);

  // 重建后消息仍可达
  await alice.core.send(bob.identity.userId, enc("after-swap"));
  await waitFor(() =>
    bob.port.of((m) => m.type === "message" && dec(m.payload) === "after-swap").length > 0);
  closeCores(alice, bob);
});

test("rtc pending clears when the pc fails, so retries stay possible", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const bob = await makeCore({ relay });

  // 假 leader：对 rtc-open 回 "closed"，模拟 PC 建连失败。
  // 回复必须走 onmessage（tab→core），否则 Core 永远收不到 rtc-state。
  alice.port.onCoreMessage = (message) => {
    if (message.type === "rtc-open") {
      setTimeout(() => alice.port.onmessage?.({ data: {
        type: "rtc-state",
        peerId: message.peerId,
        state: "closed",
      } }), 10);
    }
  };

  await alice.core.send(bob.identity.userId, enc("x"));
  await waitFor(() => alice.port.of((m) => m.type === "rtc-open").length >= 1);
  // 等待 fake leader 的 "closed" 回复被 Core 处理（onmessage 直达 Core，
  // 不会出现在 port.messages 里）。
  await new Promise((resolve) => setTimeout(resolve, 100));

  // 失败后再次显式申请：必须发出第二个 rtc-open（pending 已被清掉）。
  alice.core.requestRtc(bob.identity.userId);
  await waitFor(() => alice.port.of((m) => m.type === "rtc-open").length >= 2, 3000);
  closeCores(alice, bob);
});

test("rtc pending times out when the leader never replies", async () => {
  const relay = createFakeRelay();
  // 假 leader 只记录 rtc-open、不回任何状态：模拟冻结/无响应的 leader。
  const alice = await makeCore({ relay, rtcTimeout: 40 });
  const bob = await makeCore({ relay });

  await alice.core.send(bob.identity.userId, enc("x"));
  await waitFor(() => alice.port.of((m) => m.type === "rtc-open").length >= 1);

  // 超过 requestTimeout 后 pending 必须被清掉，显式申请应能再次发出。
  await new Promise((resolve) => setTimeout(resolve, 90));
  alice.core.requestRtc(bob.identity.userId);
  await waitFor(() => alice.port.of((m) => m.type === "rtc-open").length >= 2, 3000);
  closeCores(alice, bob);
});

test("relayStats carries real probe samples after probeNow", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  await alice.core.ensureRelay(relay.url);
  const stats = await alice.core.probeNow();
  assert.equal(stats.length, 1);
  assert.equal(stats[0].state, "open");
  assert.ok(stats[0].samples >= 1, "probe must record samples");
  assert.ok(stats[0].attempts >= 1);
  closeCores(alice);
});

test("serving appIds are re-registered after a relay reconnect", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  await alice.core.registerServices(["svc-persist"]);
  assert.ok(relay.servicesSnapshot.get("svc-persist")?.has(alice.identity.userId));

  // 意外断开 → 自动重连 → 服务声明必须自动恢复。
  const transport = relay.connections.find((t) => t.userId === alice.identity.userId);
  transport.close();
  await waitFor(
    () => relay.connections.some((t) => t.userId === alice.identity.userId && t.state === "open"),
    8000,
  );
  assert.ok(
    relay.servicesSnapshot.get("svc-persist")?.has(alice.identity.userId),
    "serving must be re-registered after reconnect",
  );
  closeCores(alice);
});

test("shutdown broadcasts hub-close to every port", async () => {
  const relay = createFakeRelay();
  const alice = await makeCore({ relay });
  const second = new FakePort();
  alice.core.addPort(second);

  alice.core.close();
  assert.ok(alice.port.of((m) => m.type === "hub-close").length > 0);
  assert.ok(second.of((m) => m.type === "hub-close").length > 0);
});
