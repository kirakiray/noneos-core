import test from "node:test";
import assert from "node:assert/strict";

import { PeerUser } from "../../nos/old-peer/user.js";
import { PeerIdentity } from "../../nos/old-peer/peer-identity.js";
import { createIdentity } from "../../nos/old-peer/identity.js";

class FakeHub {
  constructor() {
    this.userId = null;
    this.publicKey = null;
    this.registered = [];
    this.messageHandler = null;
    this.peerHandler = null;
    this.cardHandler = null;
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
  async lookupService() {
    return [];
  }
  async close() {}
}

const createUser = async () => {
  const identity = await PeerIdentity.fromKeys(await createIdentity(), "user");
  return PeerUser.fromIdentity(identity);
};

test("PeerUser owns identity and multiple connections", async () => {
  const user = await createUser();
  const hubA = new FakeHub();
  const hubB = new FakeHub();

  await user.connect({ relay: "ws://a.test", hub: hubA });
  await user.connect({ relay: "ws://b.test", hub: hubB });

  assert.equal(user.id, user.identity.id);
  assert.equal(user.nodes.length, 2);
  assert.equal(user.state, "open");
  assert.equal(hubA.userId, user.id);
  assert.equal(hubB.userId, user.id);
});

test("PeerUser services serve across connections", async () => {
  const user = await createUser();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  await user.connect({ relay: "ws://a.test", hub: hubA });
  await user.connect({ relay: "ws://b.test", hub: hubB });

  await user.services.serve("blog");
  assert.deepEqual(hubA.registered, ["blog"]);
  assert.deepEqual(hubB.registered, ["blog"]);
  assert.deepEqual(user.services.serving, ["blog"]);
});

test("PeerUser closes all connections", async () => {
  const user = await createUser();
  const hubA = new FakeHub();
  const hubB = new FakeHub();
  await user.connect({ relay: "ws://a.test", hub: hubA });
  await user.connect({ relay: "ws://b.test", hub: hubB });

  await user.close();
  assert.deepEqual(user.nodes, []);
  assert.equal(user.state, "idle");
});
