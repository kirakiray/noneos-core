import test from "node:test";
import assert from "node:assert/strict";

import { PeerRuntime } from "../../nos/old-peer/runtime.js";
import { RelayNode } from "../../nos/old-peer/relay-node.js";
import { PeerUser } from "../../nos/old-peer/user.js";
import { PeerIdentity } from "../../nos/old-peer/peer-identity.js";
import { PeerMessage } from "../../nos/old-peer/peer.js";
import { PeerCard } from "../../nos/old-peer/card.js";
import { createIdentity, verifySignature } from "../../nos/old-peer/identity.js";

const bytes = (value) => new TextEncoder().encode(value);
const text = (value) => new TextDecoder().decode(value);

class FakeHub {
  constructor() {
    this.userId = null;
    this.publicKey = null;
    this.account = null;
    this.registered = [];
    this.directory = new Map();
    this.closed = false;
    this.sent = [];
    this.rtcRequests = [];
    this.messageHandler = null;
    this.peerHandler = null;
    this.cardHandler = null;
    this.closeHandler = null;
  }

  async connect({ url, identity, account }) {
    this.url = url;
    this.account = account;
    if (identity) {
      this.userId = identity.userId;
      this.publicKey = identity.publicKey;
    }
    return this;
  }

  onMessage(handler) {
    this.messageHandler = handler;
    return () => {
      if (this.messageHandler === handler) this.messageHandler = null;
    };
  }

  onPeer(handler) {
    this.peerHandler = handler;
    return () => {
      if (this.peerHandler === handler) this.peerHandler = null;
    };
  }

  onCard(handler) {
    this.cardHandler = handler;
    return () => {
      if (this.cardHandler === handler) this.cardHandler = null;
    };
  }

  onClose(handler) {
    this.closeHandler = handler;
    return () => {
      if (this.closeHandler === handler) this.closeHandler = null;
    };
  }

  async send(peerId, data, { reliable = true, relayOnly = false } = {}) {
    this.sent.push({ peerId, data, reliable, relayOnly });
    this.peerHandler?.({ peerId, state: "open" });
    return { seq: this.sent.length, acked: reliable, attempts: 1 };
  }

  async ping() {
    return { rtt: 1, transport: "relay" };
  }

  async setCard(card) {
    return card;
  }

  async registerServices(appIds) {
    this.registered.push(...appIds);
    return { ok: true };
  }

  async lookupService(appId) {
    return this.directory.get(appId) || [];
  }

  requestRtc(peerId) {
    this.rtcRequests.push(peerId);
    return Promise.resolve(true);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.();
  }

  receive(peerId, data, seq = 1) {
    this.messageHandler?.(bytes(data), { peerId, seq });
  }

  emitCard(peerId, card) {
    this.cardHandler?.({ peerId, card });
  }
}

const newIdentity = async (account = "relay-test") =>
  PeerIdentity.fromKeys(await createIdentity(), account);

const createRuntime = async () => {
  const identity = await newIdentity();
  const runtime = await PeerRuntime.create(identity);
  return { identity, runtime };
};

test("RelayNode binds the local user and connects to one relay", async () => {
  const { identity, runtime } = await createRuntime();
  const hub = new FakeHub();

  const relayNode = await runtime.connect({
    relay: "ws://relay.test",
    hub,
  });

  assert.equal(relayNode.id, identity.userId);
  assert.equal(relayNode.account, "relay-test");
  assert.equal(relayNode.relay, "ws://relay.test");
  assert.equal(relayNode.state, "open");
  assert.equal(hub.userId, identity.userId);
  assert.equal(hub.account, "relay-test");
  assert.equal(runtime.relayNodes[0], relayNode);
  assert.equal(runtime.nodes[0], relayNode);
});

test("RelayNode.send always asks the hub for relay-only delivery", async () => {
  const { identity, runtime } = await createRuntime();
  const hub = new FakeHub();
  const relayNode = await runtime.connect({ relay: "ws://relay.test", hub });

  await relayNode.send("bob", "hi");
  assert.equal(hub.sent.length, 1);
  assert.equal(hub.sent[0].peerId, "bob");
  assert.equal(text(hub.sent[0].data), "hi");
  assert.equal(hub.sent[0].relayOnly, true);
  assert.equal(relayNode.id, identity.userId);

  runtime.close();
});

test("PeerRuntime sends and receives through a relay node", async () => {
  const { runtime } = await createRuntime();
  const hub = new FakeHub();
  await runtime.connect({ relay: "ws://relay.test", hub });

  const bob = runtime.peer("bob");
  const messages = [];
  bob.on("message", (message) => messages.push(message));

  const receipt = await bob.sendText("hello");
  assert.equal(hub.sent[0].peerId, "bob");
  assert.equal(text(hub.sent[0].data), "hello");
  assert.equal(hub.sent[0].relayOnly, false);
  assert.equal(receipt.to, "bob");
  assert.equal(bob.state, "open");

  hub.receive("bob", "hi");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].from, "bob");
  assert.equal(text(messages[0].data), "hi");

  runtime.close();
});

test("Peer handles persist when a relay node closes", async () => {
  const { runtime } = await createRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  const first = await runtime.connect({ relay: "ws://a.test", hub: hubA });
  await runtime.connect({ relay: "ws://b.test", hub: hubB });

  const bob = runtime.peer("bob");
  await bob.sendText("first");
  await first.close();

  assert.equal(runtime.peer("bob"), bob);
  assert.equal(bob.state, "open");

  await bob.sendText("second");
  assert.equal(text(hubB.sent.at(-1).data), "second");

  runtime.close();
});

test("Remote cards attach to the matching peer", async () => {
  const { runtime } = await createRuntime();
  const hub = new FakeHub();
  await runtime.connect({ relay: "ws://relay.test", hub });

  const card = PeerCard.from({ name: "Bob", bio: "remote" });
  hub.emitCard("bob", card);

  const bob = runtime.peer("bob");
  assert.equal(bob.card?.name, "Bob");
  runtime.close();
});

test("RelayNode requires an identity with a private key", () => {
  const publicIdentity = PeerIdentity.fromPublic({
    userId: "a".repeat(64),
    publicKey: "public-key",
  });
  assert.throws(() => new RelayNode(publicIdentity), /private key/);
});

test("RelayNode rejects a SharedWorker identity collision", async () => {
  const identity = await newIdentity();
  const hub = new FakeHub();
  hub.connect = async function connect() {
    this.userId = "another-user";
    return this;
  };

  const relayNode = new RelayNode(identity, { hub });
  await assert.rejects(
    relayNode.connect({ relay: "ws://relay.test" }),
    /identity mismatch/,
  );
  assert.equal(hub.closed, true);
});

test("new RelayNode(user) is adopted by the user runtime", async () => {
  const identity = await newIdentity();
  const user = PeerUser.fromIdentity(identity);
  const hub = new FakeHub();

  const relayNode = new RelayNode(user, { hub });
  await relayNode.connect({ relay: "ws://relay.test" });

  assert.equal(user.relayNodes[0], relayNode);
  assert.equal(user.nodes[0], relayNode);

  const bob = user.peer("bob");
  await bob.sendText("hi");
  assert.equal(text(hub.sent.at(-1).data), "hi");

  user.close();
});

test("PeerUser.ensure requires an explicit account", async () => {
  await assert.rejects(PeerUser.ensure(), /account name/);
  await assert.rejects(PeerUser.ensure(""), /account name/);
  await assert.rejects(PeerUser.ensure("   "), /account name/);
});

test("RtcNode only requests RTC on one relay per peer", async () => {
  const { runtime } = await createRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  const first = await runtime.connect({ relay: "ws://a.test", hub: hubA });
  await runtime.connect({ relay: "ws://b.test", hub: hubB });

  const bob = runtime.peer("bob");
  await bob.sendText("first");
  assert.deepEqual(hubA.rtcRequests, ["bob"]);
  assert.deepEqual(hubB.rtcRequests, []);

  await first.close();
  await bob.sendText("second");
  assert.deepEqual(hubB.rtcRequests, ["bob"]);

  runtime.close();
});

test("PeerMessage decodes text and JSON", () => {
  const message = new PeerMessage({
    from: "alice",
    to: "bob",
    data: JSON.stringify({ type: "ping" }),
    seq: 3,
  });

  assert.equal(message.text, '{"type":"ping"}');
  assert.deepEqual(message.json(), { type: "ping" });
  assert.deepEqual([...message.data], [...bytes('{"type":"ping"}')]);
  assert.equal(message.byteLength, message.data.byteLength);
});

test("PeerIdentity is a domain wrapper around the identity primitives", async () => {
  const identity = await newIdentity();
  assert.match(identity.userId, /^[0-9a-f]{64}$/);
  assert.equal(identity.id, identity.userId);

  const signature = await identity.sign("challenge");
  assert.equal(await verifySignature(identity.publicKey, "challenge", signature), true);

  const restored = await PeerIdentity.fromKeys({
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
  });
  assert.equal(restored.userId, identity.userId);
  assert.equal(restored.toPublicJSON().userId, identity.userId);
  assert.equal(restored.toPublicJSON().publicKey, identity.publicKey);
  assert.match(identity.card.name, /^relay-test /);
  identity.card.update({ name: "Alice", bio: "hello" });
  assert.equal(identity.card.name, "Alice");
  assert.ok(identity.card.updatedAt);
});
