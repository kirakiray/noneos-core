import test from "node:test";
import assert from "node:assert/strict";

import {
  PeerClient,
  PeerIdentity,
  PeerService,
  PeerUser,
  createIdentity,
} from "../../nos/peer/index.js";
import { AppRealtime } from "../../nos/peer/app/app-realtime.js";
import { createFakeRelay } from "./helpers/fake-relay.js";
import { MemoryStorage, waitFor } from "./helpers/memory-storage.js";

const setup = async () => {
  const relay = createFakeRelay();
  const makeUser = async (name) => {
    const identity = new PeerIdentity(await createIdentity(), name);
    relay.registerIdentity(identity);
    const storage = new MemoryStorage();
    const client = new PeerClient({
      account: name,
      forceLocal: true,
      coreOptions: {
        account: name,
        createTransport: () => relay.createTransport(),
        storage,
        pins: new MemoryStorage(),
      },
    });
    const user = new PeerUser(identity, { client });
    await user.connect({ relay: relay.url, rtc: false });
    return { user, identity, storage, client };
  };
  const alice = await makeUser("alice");
  const bob = await makeUser("bob");
  return { relay, alice, bob };
};

const delay = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test("openApp send/on delivers app-scoped messages with meta and channel", async () => {
  const { alice, bob } = await setup();
  try {
    const gameA = alice.user.openApp("game", { storage: new MemoryStorage() });
    const gameB = bob.user.openApp("game", { storage: new MemoryStorage() });
    const otherB = bob.user.openApp("other", { storage: new MemoryStorage() });
    const rawMessages = [];
    bob.user.peer(alice.user.id).on("message", (msg) => rawMessages.push(msg));

    const received = [];
    const otherReceived = [];
    gameB.on("message", (msg) => received.push(msg));
    otherB.on("message", (msg) => otherReceived.push(msg));
    await delay();

    const receipt = await gameA.send(bob.user.id, new Uint8Array([9, 8, 7]), {
      channel: "state",
      meta: { region: "north" },
    });
    assert.equal(receipt.acked, true);
    await waitFor(() => received.length === 1);
    const msg = received[0];
    assert.equal(msg.from, alice.user.id);
    assert.equal(msg.to, bob.user.id);
    assert.equal(msg.appId, "game");
    assert.equal(msg.channel, "state");
    assert.deepEqual([...msg.data], [9, 8, 7]);
    assert.deepEqual(msg.meta, { region: "north" });
    assert.equal(msg.reliable, true);
    assert.equal(msg.via, "relay");
    assert.equal(typeof msg.receivedAt, "number");
    assert.equal(otherReceived.length, 0, "appId must isolate services");
    assert.equal(rawMessages.length, 0, "app frames must not leak to raw peer messages");

    await gameA.send(bob.user.id, { x: 1, y: 2 }, { channel: "json" });
    await waitFor(() => received.length === 2);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(received[1].data)), {
      x: 1,
      y: 2,
    });
    assert.equal(received[1].channel, "json");
    assert.equal(received[1].meta, null);

    const unreliableReceipt = await gameA.send(bob.user.id, "fire", { reliable: false });
    assert.equal(unreliableReceipt.acked, false);
    await waitFor(() => received.length === 3);
    assert.equal(received[2].reliable, false);
  } finally {
    alice.user.close();
    bob.user.close();
  }
});

test("unsubscribed app and closed service do not receive messages", async () => {
  const { alice, bob } = await setup();
  try {
    const gameA = alice.user.openApp("game", { storage: new MemoryStorage() });
    await delay();
    // Bob 尚未打开 game：帧到 Core 后被丢弃，不应触发 PeerUser 的裸 message。
    const rawMessages = [];
    bob.user.peer(alice.user.id).on("message", (msg) => rawMessages.push(msg));
    await gameA.send(bob.user.id, "ignored");
    await delay(20);
    assert.equal(rawMessages.length, 0);

    const gameB = bob.user.openApp("game", { storage: new MemoryStorage() });
    const received = [];
    gameB.on("message", (msg) => received.push(msg));
    await delay();
    await gameA.send(bob.user.id, "first");
    await waitFor(() => received.length === 1);
    assert.equal(new TextDecoder().decode(received[0].data), "first");

    gameB.close();
    await delay();
    await gameA.send(bob.user.id, "second");
    await delay(30);
    assert.equal(received.length, 1, "closed service must be unsubscribed");
  } finally {
    alice.user.close();
    bob.user.close();
  }
});

test("send validates payload/meta/limits and returns receipt shape", async () => {
  const { alice, bob } = await setup();
  try {
    const gameA = alice.user.openApp("game", { storage: new MemoryStorage() });
    const gameB = bob.user.openApp("game", { storage: new MemoryStorage() });
    const received = [];
    gameB.on("message", (msg) => received.push(msg));
    await delay();

    await assert.rejects(
      () => gameA.send(bob.user.id, new Uint8Array(16 * 1024 + 1)),
      (err) => err.code === "message-too-large",
    );
    await assert.rejects(
      () => gameA.send(bob.user.id, new Uint8Array(16 * 1024 - 2), { meta: { a: 1 } }),
      (err) => err.code === "message-too-large",
    );
    await assert.rejects(
      () => gameA.send(bob.user.id, 123),
      (err) => err.code === "invalid-payload",
    );
    await assert.rejects(
      () => gameA.send(bob.user.id, "x", { meta: "bad" }),
      (err) => err.code === "invalid-meta",
    );
    await assert.rejects(
      () => gameA.send(alice.user.id, "x"),
      (err) => err.code === "invalid-peer",
    );

    const receipt = await gameA.send(bob.user.id, new Uint8Array(16 * 1024), {
      meta: null,
    });
    assert.equal(typeof receipt.to, "string");
    assert.equal(typeof receipt.seq, "number");
    assert.equal(receipt.acked, true);
    await waitFor(() => received.length === 1);
    assert.equal(received[0].data.byteLength, 16 * 1024);
  } finally {
    alice.user.close();
    bob.user.close();
  }
});

const makeFakeNode = (id) => ({
  id,
  on() {
    return () => {};
  },
  peer() {
    throw new Error("not used by this test");
  },
  _subscribeApp() {},
  _unsubscribeApp() {},
});

test("broadcast reaches another tab instance of the same app", async () => {
  const tabA = new PeerService(makeFakeNode("user-1"), "game", {
    storage: new MemoryStorage(),
    tabs: "all",
  });
  const tabB = new PeerService(makeFakeNode("user-1"), "game", {
    storage: new MemoryStorage(),
    tabs: "all",
  });
  try {
    const tabs = [];
    tabB.on("tab", (msg) => tabs.push(msg));
    await delay(20);
    const posted = tabA.broadcast(new Uint8Array([4, 5]), { meta: { tab: true } });
    assert.equal(posted, true);
    await waitFor(() => tabs.length === 1);
    assert.deepEqual([...tabs[0].data], [4, 5]);
    assert.deepEqual(tabs[0].meta, { tab: true });
    assert.equal(tabs[0].fromTab, tabA.tabId);
    assert.equal(typeof tabs[0].receivedAt, "number");
  } finally {
    tabA.close();
    tabB.close();
  }
});

test("claim grants a single owner and supports wait handoff", async () => {
  const tabA = new PeerService(makeFakeNode("user-2"), "game", {
    storage: new MemoryStorage(),
    tabs: "all",
  });
  const tabB = new PeerService(makeFakeNode("user-2"), "game", {
    storage: new MemoryStorage(),
    tabs: "all",
  });
  try {
    const ownersA = [];
    tabA.on("owner", ({ owner }) => ownersA.push(owner));
    const first = await tabA.claim();
    assert.equal(first.owner, true);
    assert.equal(tabA.owner, true);

    const second = await tabB.claim();
    assert.equal(second.owner, false);
    assert.equal(tabB.owner, false);

    const waiting = tabB.claim({ wait: true });
    assert.equal(tabA.release(), true);
    const handoff = await waiting;
    assert.equal(handoff.owner, true);
    assert.equal(tabB.owner, true);
    assert.deepEqual(ownersA, [true, false]);

    tabB.release();
    assert.equal(tabB.owner, false);
  } finally {
    tabA.close();
    tabB.close();
  }
});

test("tabs single mode auto-claims for the app instance", async () => {
  const tabA = new PeerService(makeFakeNode("user-3"), "game", {
    storage: new MemoryStorage(),
    tabs: "single",
  });
  try {
    await waitFor(() => tabA.owner === true, 1000);
    const a = await tabA.claim();
    assert.equal(a.owner, true);
  } finally {
    tabA.close();
  }
});

test("AppRealtime only delivers remote messages to owner once claimed", async () => {
  const node = makeFakeNode("user-4");
  const tabA = new AppRealtime(node, "game");
  const tabB = new AppRealtime(node, "game");
  try {
    const receivedA = [];
    const receivedB = [];
    tabA.on("message", (msg) => receivedA.push(msg));
    tabB.on("message", (msg) => receivedB.push(msg));
    await tabA.claim();
    await delay(30);

    const event = {
      appId: "game",
      peerId: "remote-user",
      channel: "state",
      data: new Uint8Array([1]),
      meta: { n: 1 },
      reliable: true,
      via: "relay",
      seq: 1,
      receivedAt: Date.now(),
    };
    tabA._receive(event);
    tabB._receive(event);
    assert.equal(receivedA.length, 1);
    assert.equal(receivedB.length, 0);

    tabA.release();
    await delay(30);
    tabB._receive(event);
    assert.equal(receivedB.length, 1, "after release all tabs receive again");
  } finally {
    tabA.close();
    tabB.close();
  }
});
