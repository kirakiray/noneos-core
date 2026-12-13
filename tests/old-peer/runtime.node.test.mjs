import test from "node:test";
import assert from "node:assert/strict";

import { PeerRuntime } from "../../nos/old-peer/runtime.js";
import { PeerIdentity } from "../../nos/old-peer/peer-identity.js";
import { createIdentity } from "../../nos/old-peer/identity.js";

class FakeHub {
  constructor() {
    this.userId = null;
    this.publicKey = null;
    this.registered = [];
    this.directory = new Map();
    this.closed = false;
    this.messageHandler = null;
    this.peerHandler = null;
    this.cardHandler = null;
    this.closeHandler = null;
  }

  async connect({ identity }) {
    if (identity) {
      this.userId = identity.userId;
      this.publicKey = identity.publicKey;
    }
    return this;
  }

  onMessage(handler) {
    this.messageHandler = handler;
    return () => {};
  }

  onPeer(handler) {
    this.peerHandler = handler;
    return () => {};
  }

  onCard(handler) {
    this.cardHandler = handler;
    return () => {};
  }

  async send() {
    return { seq: 1, acked: true, attempts: 1 };
  }

  async setCard(card) {
    return card;
  }

  async registerServices(appIds) {
    this.registered.push(...appIds);
  }

  async lookupService(appId) {
    if (this.probeDelay) await new Promise((resolve) => setTimeout(resolve, this.probeDelay));
    return this.directory.get(appId) || [];
  }

  onClose(handler) {
    this.closeHandler = handler;
    return () => {
      if (this.closeHandler === handler) this.closeHandler = null;
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.();
  }
}

const newRuntime = async () => {
  const identity = await PeerIdentity.fromKeys(await createIdentity(), "multi");
  const runtime = PeerRuntime.create(identity);
  return runtime;
};

test("PeerRuntime connects multiple relays under one identity", async () => {
  const runtime = await newRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();

  await runtime.connect({ relay: "ws://relay-a.test", hub: hubA });
  await runtime.connect({ relay: "ws://relay-b.test", hub: hubB });

  assert.equal(runtime.nodes.length, 2);
  assert.equal(runtime.state, "open");
  assert.equal(runtime.id, runtime.identity.userId);
  assert.equal(hubA.userId, runtime.id);
  assert.equal(hubB.userId, runtime.id);
});

test("PeerRuntime serves and discovers across relays", async () => {
  const runtime = await newRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  hubA.directory.set("chat", ["bob", "carol"]);
  hubB.directory.set("chat", ["carol", "dave"]);
  await runtime.connect({ relay: "ws://relay-a.test", hub: hubA });
  await runtime.connect({ relay: "ws://relay-b.test", hub: hubB });

  await runtime.services.serve("chat");
  assert.deepEqual(hubA.registered, ["chat"]);
  assert.deepEqual(hubB.registered, ["chat"]);

  assert.deepEqual(await runtime.services.lookup("chat"), ["bob", "carol", "dave"]);
  const peers = await runtime.services.find("chat");
  assert.deepEqual(peers.map((peer) => peer.id), ["bob", "carol", "dave"]);
  assert.equal(peers[1], runtime.peer("carol"));
});

test("PeerRuntime reroutes a peer to a surviving connection", async () => {
  const runtime = await newRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  const first = await runtime.connect({ relay: "ws://relay-a.test", hub: hubA });
  await runtime.connect({ relay: "ws://relay-b.test", hub: hubB });

  const bob = runtime.peer("bob");
  await first.close();

  // Peer 是 runtime 级句柄，换 Relay 不换对象
  assert.equal(runtime.peer("bob"), bob);
  assert.equal(bob.state, "idle");
});

test("PeerRuntime records RTT scores for each relay", async () => {
  const runtime = await newRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  hubA.probeDelay = 35;
  hubB.probeDelay = 2;
  await runtime.connect({ relay: "ws://relay-a.test", hub: hubA });
  await runtime.connect({ relay: "ws://relay-b.test", hub: hubB });

  await runtime.probeNow();
  const stats = runtime.relayStats;
  const a = stats.find((item) => item.node === runtime.nodes[0]);
  const b = stats.find((item) => item.node === runtime.nodes[1]);

  assert.ok(a.rtt > b.rtt);
  assert.ok(b.failureRate === 0);
  assert.ok(b.rtt > 0);
});

test("PeerRuntime disconnects and reconnects a relay without losing others", async () => {
  const runtime = await newRuntime();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  await runtime.connect({ relay: "ws://relay-a.test", hub: hubA });
  await runtime.connect({ relay: "ws://relay-b.test", hub: hubB });

  assert.equal(await runtime.disconnect("ws://relay-a.test"), true);
  assert.equal(runtime.nodes.length, 1);
  assert.equal(runtime.nodes[0].relay, "ws://relay-b.test");
  assert.equal(runtime.state, "open");

  const freshHubA = new FakeHub();
  const node = await runtime.reconnect("ws://relay-a.test", { hub: freshHubA });
  assert.equal(node.state, "open");
  assert.equal(runtime.nodes.length, 2);
  assert.equal(freshHubA.closed, false);
});

test("PeerRuntime automatically reconnects a closed relay with backoff", async () => {
  const runtime = await newRuntime();
  const hub = new FakeHub();

  const nodeA = await runtime.connect({ relay: "ws://relay-auto.test", hub });
  await runtime.services.serve("blog");
  assert.deepEqual(hub.registered, ["blog"]);
  assert.equal(runtime.state, "open");

  hub.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runtime.state, "reconnecting");

  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(runtime.nodes.length, 1);
  assert.equal(runtime.nodes[0].state, "open");
  assert.notEqual(runtime.nodes[0], nodeA);
  assert.deepEqual(hub.registered, ["blog", "blog"]);
});

test("a closed runtime rejects new connections", async () => {
  const runtime = await newRuntime();
  await runtime.close();
  await assert.rejects(
    runtime.connect({ relay: "ws://relay-after-close.test", hub: new FakeHub() }),
    /closed/,
  );
});

test("PeerDirectory find honors the result limit", async () => {
  const runtime = await newRuntime();
  const hub = new FakeHub();
  hub.directory.set("many", Array.from({ length: 20 }, (_, index) => `user-${index}`));
  await runtime.connect({ relay: "ws://relay-many.test", hub });
  const peers = await runtime.services.find("many", { limit: 5 });
  assert.equal(peers.length, 5);
  assert.deepEqual(peers.map((peer) => peer.id), ["user-0", "user-1", "user-2", "user-3", "user-4"]);
});
