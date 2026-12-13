import test from "node:test";
import assert from "node:assert/strict";

import { RelayMux, decodeMuxFrame, encodeMuxFrame } from "../../nos/old-peer/relay/mux.js";
import { WebSocketTransport } from "../../nos/old-peer/relay/websocket-transport.js";
import { PeerHub } from "../../nos/old-peer/hub/hub.js";
import { PeerSession } from "../../nos/old-peer/session.js";
import { encodeFrame, FrameType } from "../../nos/old-peer/framing.js";
import { createIdentity } from "../../nos/old-peer/identity.js";
import { PeerCard } from "../../nos/old-peer/card.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const bytes = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);

const waitFor = async (predicate, timeout = 3000) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

class FakeTransport {
  constructor(name) {
    this.name = name;
    this.state = "open";
    this.peer = null;
    this.messageHandler = null;
    this.closeHandler = null;
    this.sent = [];
  }
  attach(peer) {
    this.peer = peer;
  }
  onMessage(handler) {
    this.messageHandler = handler;
    return () => {
      if (this.messageHandler === handler) this.messageHandler = null;
    };
  }
  onClose(handler) {
    this.closeHandler = handler;
    return () => {
      if (this.closeHandler === handler) this.closeHandler = null;
    };
  }
  async send(data) {
    this.sent.push(data);
    this.peer?.deliver(data);
  }
  deliver(data) {
    this.messageHandler?.(data.slice());
  }
  close() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.closeHandler?.();
  }
}

const createTransportPair = () => {
  const a = new FakeTransport("a");
  const b = new FakeTransport("b");
  a.attach(b);
  b.attach(a);
  return [a, b];
};

class FakePort {
  constructor(name) {
    this.name = name;
    this.messages = [];
    this.onmessage = null;
    this.started = false;
    this.closed = false;
  }
  postMessage(message) {
    this.messages.push(message);
  }
  start() {
    this.started = true;
  }
  close() {
    this.closed = true;
  }
  receive(message) {
    this.onmessage?.({ data: message });
  }
}

const createHubPair = async (sessionOptions = {}) => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const keys = new Map([
    [alice.userId, alice.publicKey],
    [bob.userId, bob.publicKey],
  ]);
  const [ta, tb] = createTransportPair();
  const muxA = new RelayMux({ transport: ta, localId: alice.userId });
  const muxB = new RelayMux({ transport: tb, localId: bob.userId });
  const resolvePublicKey = async (id) => keys.get(id);
  const hubA = new PeerHub({ mux: muxA, identity: alice, resolvePublicKey, sessionOptions });
  const hubB = new PeerHub({ mux: muxB, identity: bob, resolvePublicKey, sessionOptions });
  return { alice, bob, keys, hubA, hubB, ta, tb };
};

test("mux frame roundtrip and demultiplexing", () => {
  const inner = encodeFrame({ type: FrameType.DATA, seq: 1, ack: 0, payload: bytes("x") });
  const encoded = encodeMuxFrame({ from: "alice", to: "bob", frame: inner });
  const decoded = decodeMuxFrame(encoded);
  assert.equal(decoded.from, "alice");
  assert.equal(decoded.to, "bob");
  assert.deepEqual([...decoded.frame], [...inner]);

  const [ta] = createTransportPair();
  const mux = new RelayMux({ transport: ta, localId: "alice" });
  const bob = mux.link("bob");
  const carol = mux.link("carol");
  const gotBob = [];
  const gotCarol = [];
  bob.onFrame((frame) => gotBob.push(decodeMuxFrame(encodeMuxFrame({ from: "carol", to: "alice", frame })) && frame));
  carol.onFrame((frame) => gotCarol.push(frame));

  ta.deliver(encodeMuxFrame({ from: "carol", to: "alice", frame: inner }));
  assert.equal(gotBob.length, 0);
  assert.equal(gotCarol.length, 1);
});

test("PeerSession works over multiplexed relay links", async () => {
  const [ta, tb] = createTransportPair();
  const muxA = new RelayMux({ transport: ta, localId: "alice" });
  const muxB = new RelayMux({ transport: tb, localId: "bob" });
  const sessionA = new PeerSession({ link: muxA.link("bob") }).start();
  const sessionB = new PeerSession({ link: muxB.link("alice") }).start();

  const received = [];
  sessionB.onMessage((payload, meta) => received.push({ text: text(payload), seq: meta.seq }));

  const result = await sessionA.send(bytes("hello"));
  await tick();
  assert.equal(result.acked, true);
  assert.deepEqual(received, [{ text: "hello", seq: 1 }]);
});

test("PeerHub broadcasts to all tabs and accepts sends from any tab", async () => {
  const { alice, bob, hubA, hubB } = await createHubPair();

  const tabA1 = new FakePort("a1");
  const tabA2 = new FakePort("a2");
  const tabB = new FakePort("b");
  hubA.registerPort(tabA1);
  hubA.registerPort(tabA2);
  hubB.registerPort(tabB);

  await hubA.send(bob.userId, bytes("from-a"));
  await waitFor(() => tabB.messages.some((m) => m.type === "message"));
  assert.equal(text(tabB.messages.filter((m) => m.type === "message").at(-1).payload), "from-a");

  tabA1.receive({
    type: "send",
    id: 42,
    peerId: bob.userId,
    data: bytes("from-tab"),
    reliable: true,
  });
  await waitFor(() => tabA1.messages.some((m) => m.type === "sent" && m.id === 42));
  await waitFor(() =>
    tabB.messages.some((m) => m.type === "message" && text(m.payload) === "from-tab"),
  );

  await hubB.send(alice.userId, bytes("from-b"));
  await waitFor(() =>
    tabA1.messages.some((m) => m.type === "message" && text(m.payload) === "from-b"),
  );
  assert.ok(
    tabA2.messages.some((m) => m.type === "message" && text(m.payload) === "from-b"),
  );

  hubA.close();
  hubB.close();
});

test("PeerHub recovers after a peer session closes", async () => {
  const { bob, hubA, hubB, tb } = await createHubPair({
    heartbeatInterval: 20,
    heartbeatTimeout: 8,
    ackTimeout: 40,
    maxRetries: 1,
  });
  const tabA = new FakePort("a");
  const tabB = new FakePort("b");
  hubA.registerPort(tabA);
  hubB.registerPort(tabB);

  await hubA.send(bob.userId, bytes("first"));
  await waitFor(() => tabB.messages.some((m) => m.type === "message"));

  // 丢掉 B 的所有响应，让 A 的心跳超时
  const originalSend = tb.send.bind(tb);
  tb.send = async () => {};
  await waitFor(() =>
    tabA.messages.some((m) => m.type === "peer-close" && m.peerId === bob.userId) &&
    tabB.messages.some((m) => m.type === "peer-close" && m.peerId !== bob.userId),
  );
  const closed = tabA.messages.find((m) => m.type === "peer-close");
  assert.match(closed.reason, /heartbeat timeout/);

  // 恢复链路后，下一次 send 应自动重建会话
  tb.send = originalSend;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await hubA.send(bob.userId, bytes("second"));
  await waitFor(() =>
    tabB.messages.some((m) => m.type === "message" && text(m.payload) === "second"),
  );

  hubA.close();
  hubB.close();
});

test("PeerHub exchanges public cards when sessions open", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const keys = new Map([
    [alice.userId, alice.publicKey],
    [bob.userId, bob.publicKey],
  ]);
  const [ta, tb] = createTransportPair();
  const muxA = new RelayMux({ transport: ta, localId: alice.userId });
  const muxB = new RelayMux({ transport: tb, localId: bob.userId });
  const cardA = PeerCard.from({ name: "Alice", bio: "A" }).bindIdentity(alice);
  const cardB = PeerCard.from({ name: "Bob", bio: "B" }).bindIdentity(bob);
  await cardA.sign(alice);
  await cardB.sign(bob);

  const resolvePublicKey = async (id) => keys.get(id);
  const hubA = new PeerHub({
    mux: muxA,
    identity: { ...alice, card: cardA },
    resolvePublicKey,
  });
  const hubB = new PeerHub({
    mux: muxB,
    identity: { ...bob, card: cardB },
    resolvePublicKey,
  });
  const tabA = new FakePort("a");
  const tabB = new FakePort("b");
  hubA.registerPort(tabA);
  hubB.registerPort(tabB);

  await hubA.send(bob.userId, bytes("hello"));
  await waitFor(() =>
    tabB.messages.some((m) => m.type === "card" && m.peerId === alice.userId) &&
    tabA.messages.some((m) => m.type === "card" && m.peerId === bob.userId),
  );

  const cardForBob = tabB.messages.find(
    (message) => message.type === "card" && message.peerId === alice.userId,
  );
  const cardForAlice = tabA.messages.find(
    (message) => message.type === "card" && message.peerId === bob.userId,
  );
  assert.equal(cardForBob?.card?.name, "Alice");
  assert.equal(cardForAlice?.card?.name, "Bob");
  assert.equal(hubA.card.name, "Alice");

  hubA.close();
  hubB.close();
});

test("PeerHub announces peer session open and close", async () => {
  const { alice, bob, hubA, hubB } = await createHubPair();
  const tabA = new FakePort("a");
  const tabB = new FakePort("b");
  hubA.registerPort(tabA);
  hubB.registerPort(tabB);

  await hubA.send(bob.userId, bytes("hello"));
  await waitFor(() =>
    tabA.messages.some((m) => m.type === "peer-open" && m.peerId === bob.userId) &&
    tabB.messages.some((m) => m.type === "peer-open" && m.peerId === alice.userId),
  );

  hubA.close("done");
  assert.ok(
    tabA.messages.some(
      (message) =>
        message.type === "peer-close" &&
        message.peerId === bob.userId &&
        message.reason === "done",
    ),
  );
  hubB.close();
});

test("WebSocketTransport connects, sends and receives binary frames", async () => {
  class MockSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.binaryType = "blob";
      MockSocket.instance = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.onclose?.();
    }
  }

  const transport = new WebSocketTransport("ws://relay.test", {
    WebSocketImpl: MockSocket,
    connectTimeout: 1000,
  });
  const received = [];
  transport.onMessage((data) => received.push(data));

  await transport.connect();
  assert.equal(transport.state, "open");
  await transport.send(bytes("ping"));
  assert.deepEqual([...MockSocket.instance.sent[0]], [...bytes("ping")]);

  MockSocket.instance.onmessage({ data: bytes("pong").buffer });
  assert.equal(text(received[0]), "pong");
  transport.close();
  assert.equal(transport.state, "closed");
});

test("PeerHub broadcasts hub-close when its transport closes", async () => {
  const identity = await createIdentity();
  const [ta] = createTransportPair();
  const mux = new RelayMux({ transport: ta, localId: identity.userId });
  const hub = new PeerHub({
    mux,
    transport: ta,
    identity,
    resolvePublicKey: async () => null,
  });
  const tab = new FakePort("a");
  hub.registerPort(tab);

  ta.close();
  await tick();
  assert.ok(tab.messages.some((message) => message.type === "hub-close"));
});
