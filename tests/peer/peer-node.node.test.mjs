import test from "node:test";
import assert from "node:assert/strict";

import { PeerNode } from "../../nos/peer/node.js";
import { PeerIdentity } from "../../nos/peer/peer-identity.js";
import { PeerMessage } from "../../nos/peer/peer.js";
import { createIdentity, verifySignature } from "../../nos/peer/identity.js";

const bytes = (value) => new TextEncoder().encode(value);
const text = (value) => new TextDecoder().decode(value);

class FakeHub {
  constructor() {
    this.userId = null;
    this.publicKey = null;
    this.connectedUrl = null;
    this.account = null;
    this.closed = false;
    this.sent = [];
    this.registered = [];
    this.directory = new Map();
    this.messageHandler = null;
    this.peerHandler = null;
    this.cardHandler = null;
  }

  async connect({ url, identity, account }) {
    this.connectedUrl = url;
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

  emitCard(peerId, card) {
    this.cardHandler?.({ peerId, card });
  }

  async send(peerId, data, { reliable = true } = {}) {
    this.sent.push({ peerId, data, reliable });
    this.peerHandler?.({ peerId, state: "open" });
    return { seq: this.sent.length, acked: reliable, attempts: 1 };
  }

  async registerServices(appIds) {
    this.registered.push(...appIds);
    return { ok: true };
  }

  async lookupService(appId) {
    return this.directory.get(appId) || [];
  }

  async close() {
    this.closed = true;
  }

  receive(peerId, data, seq = 1) {
    this.messageHandler?.(bytes(data), { peerId, seq });
  }
}

const newIdentity = async (account = "default") =>
  PeerIdentity.fromKeys(await createIdentity(), account);

const createNode = async () => {
  const identity = await newIdentity();
  const hub = new FakeHub();
  const node = await PeerNode.connect({
    hub,
    identity,
    relay: "ws://relay.test",
  });
  return { identity, hub, node };
};

test("PeerNode resolves one Peer instance and sends through it", async () => {
  const { identity, hub, node } = await createNode();

  assert.equal(node.id, identity.userId);
  assert.equal(node.identity, identity);
  assert.equal(node.state, "open");
  assert.equal(node.account, "default");
  assert.equal(hub.account, "default");
  assert.equal(hub.connectedUrl, "ws://relay.test");

  const bob = node.peer("bob");
  assert.equal(node.peer("bob"), bob);
  assert.equal(bob.id, "bob");
  assert.equal(bob.state, "idle");
  assert.deepEqual(node.peers.map((peer) => peer.id), ["bob"]);

  const states = [];
  bob.on("state", ({ state }) => states.push(state));

  const receipt = await bob.sendText("hello");
  assert.equal(text(hub.sent[0].data), "hello");
  assert.equal(hub.sent[0].reliable, true);
  assert.equal(receipt.to, "bob");
  assert.equal(receipt.seq, 1);
  assert.equal(receipt.acked, true);
  assert.equal(bob.state, "open");
  assert.deepEqual(states, ["connecting", "open"]);
});

test("Peer can reopen after its session closes", async () => {
  const { hub, node } = await createNode();
  const bob = node.peer("bob");

  await bob.sendText("first");
  assert.equal(bob.state, "open");

  hub.peerHandler?.({ peerId: "bob", state: "closed", reason: "heartbeat timeout" });
  assert.equal(bob.state, "closed");

  await bob.sendText("second");
  assert.equal(text(hub.sent.at(-1).data), "second");
  assert.equal(bob.state, "open");
});

test("PeerNode routes incoming messages and node events", async () => {
  const { hub, node } = await createNode();
  const alice = node.peer("alice");
  const peerMessages = [];
  const nodeMessages = [];

  alice.on("message", (message) => peerMessages.push(message));
  node.on("message", (message) => nodeMessages.push(message));

  hub.receive("alice", "hi from alice", 7);

  assert.equal(peerMessages.length, 1);
  assert.equal(peerMessages[0].from, "alice");
  assert.equal(peerMessages[0].to, node.id);
  assert.equal(peerMessages[0].seq, 7);
  assert.equal(peerMessages[0].text, "hi from alice");
  assert.equal(nodeMessages.length, 1);
  assert.equal(alice.state, "open");
});

test("PeerNode attaches remote cards to the matching Peer", async () => {
  const { hub, node } = await createNode();
  const bob = node.peer("bob");
  const peerCards = [];
  const nodeCards = [];

  bob.on("card", (card) => peerCards.push(card));
  node.on("card", ({ peer, card }) => nodeCards.push({ peer, card }));
  hub.emitCard("bob", { name: "Bob", bio: "hello" });

  assert.equal(bob.card.name, "Bob");
  assert.equal(bob.card.bio, "hello");
  assert.equal(peerCards.length, 1);
  assert.equal(nodeCards.length, 1);
  assert.equal(nodeCards[0].peer, bob);
});

test("service discovery returns Peer objects without the local user", async () => {
  const { hub, node } = await createNode();
  hub.directory.set("chat-v1", ["bob", node.id, "carol"]);

  await node.services.serve(["chat-v1", "presence"]);
  assert.deepEqual(hub.registered, ["chat-v1", "presence"]);
  assert.deepEqual(node.services.serving, ["chat-v1", "presence"]);

  const peers = await node.services.find("chat-v1");
  assert.deepEqual(peers.map((peer) => peer.id), ["bob", "carol"]);
  assert.equal(peers[0], node.peer("bob"));

  const userIds = await node.services.lookup("chat-v1");
  assert.deepEqual(userIds, ["bob", node.id, "carol"]);
});

test("PeerNode close closes peers and rejects new sends", async () => {
  const { hub, node } = await createNode();
  const bob = node.peer("bob");
  await bob.sendText("before close");

  await node.close("done");

  assert.equal(node.state, "closed");
  assert.equal(bob.state, "closed");
  assert.equal(hub.closed, true);
  await assert.rejects(bob.sendText("after close"), /closed/);
  assert.throws(() => node.peer(node.id), /local identity/);
});

test("PeerNode can use an identity managed by the SharedWorker", async () => {
  const hub = new FakeHub();
  hub.connect = async function connect() {
    this.userId = "worker-user";
    this.publicKey = "worker-public-key";
    return this;
  };

  const node = await PeerNode.connect({ hub, relay: "ws://relay.test" });
  assert.equal(node.id, "worker-user");
  assert.equal(node.identity.publicKey, "worker-public-key");
  assert.equal(node.identity.hasPrivateKey, false);
  assert.equal(node.identity.userId, "worker-user");
  assert.equal(node.identity.publicKey, "worker-public-key");
  assert.match(node.identity.card.name, /^探索者 /);
  await assert.rejects(node.identity.sign("challenge"), /no private key/);
});

test("PeerNode derives the account from an explicit identity", async () => {
  const identity = await newIdentity("work");
  const hub = new FakeHub();
  const node = await PeerNode.connect({
    hub,
    identity,
    relay: "ws://relay.test",
  });

  assert.equal(node.account, "work");
  assert.equal(hub.account, "work");
});

test("PeerNode rejects a SharedWorker identity collision", async () => {
  const identity = await newIdentity();
  const hub = new FakeHub();
  hub.connect = async function connect() {
    this.userId = "another-user";
    return this;
  };

  await assert.rejects(
    PeerNode.connect({ hub, identity, relay: "ws://relay.test" }),
    /identity mismatch/,
  );
  assert.equal(hub.closed, true);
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
  assert.match(identity.card.name, /^探索者 /);
  identity.card.update({ name: "Alice", bio: "hello" });
  assert.equal(identity.card.name, "Alice");
  assert.ok(identity.card.updatedAt);
});
