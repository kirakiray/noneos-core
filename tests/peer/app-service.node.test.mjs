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

test("sendLarge chunks/reassembles, emits progress and waits for receiver ACK", async () => {
  const { alice, bob } = await setup();
  try {
    const sender = alice.user.openApp("large", { storage: new MemoryStorage() });
    const receiver = bob.user.openApp("large", { storage: new MemoryStorage() });
    const messages = [];
    receiver.on("message", (msg) => messages.push(msg));
    await delay();

    const total = 200 * 1024 + 7; // 4 x 64 KiB chunks
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i++) payload[i] = i % 251;
    const progress = [];
    const receipt = await sender.sendLarge(bob.user.id, payload, {
      channel: "map",
      meta: { name: "map.bin", region: "north" },
      onProgress: (info) => progress.push(info),
    });

    assert.equal(receipt.acked, true);
    assert.equal(receipt.bytes, total);
    assert.equal(receipt.chunks, Math.ceil(total / (64 * 1024)));
    assert.equal(typeof receipt.id, "string");
    assert.ok(receipt.id.length > 0);
    await waitFor(() => progress.length === receipt.chunks);
    assert.equal(progress.length, receipt.chunks);
    assert.equal(progress.at(-1).sent, total);
    assert.equal(progress.at(-1).total, total);
    assert.equal(progress.at(-1).percent, 100);
    assert.equal(progress.at(-1).chunksSent, receipt.chunks);
    assert.equal(progress.at(-1).chunksTotal, receipt.chunks);
    assert.equal(typeof progress.at(-1).bytesPerSecond, "number");
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i].sent >= progress[i - 1].sent);
    }

    await waitFor(() => messages.length === 1);
    const msg = messages[0];
    assert.equal(msg.from, alice.user.id);
    assert.equal(msg.appId, "large");
    assert.equal(msg.channel, "map");
    assert.equal(msg.large, true);
    assert.equal(msg.reliable, true);
    assert.equal(msg.data.byteLength, total);
    assert.deepEqual([...msg.data.subarray(0, 64)], [...payload.subarray(0, 64)]);
    assert.deepEqual([...msg.data.subarray(total - 64)], [...payload.subarray(total - 64)]);
    assert.deepEqual(msg.meta, { name: "map.bin", region: "north" });
  } finally {
    alice.user.close();
    bob.user.close();
  }
});

test("sendLarge enforces limits, timeout and abort", async () => {
  const { alice, bob } = await setup();
  try {
    const sender = alice.user.openApp("large-limits", { storage: new MemoryStorage() });
    const receiver = bob.user.openApp("large-limits", { storage: new MemoryStorage() });
    const emptyMessages = [];
    receiver.on("message", (msg) => emptyMessages.push(msg));
    await delay();

    await assert.rejects(
      () => sender.sendLarge(bob.user.id, new Uint8Array(1024 * 1024 + 1)),
      (err) => err.code === "message-too-large",
    );
    await assert.rejects(
      () => sender.sendLarge(bob.user.id, new Uint8Array(1024 * 1024 - 1), {
        meta: { a: 1 },
      }),
      (err) => err.code === "message-too-large",
    );
    await assert.rejects(
      () => sender.sendLarge(bob.user.id, new Uint8Array(10), {
        meta: { huge: "x".repeat(16 * 1024) },
      }),
      (err) => err.code === "invalid-meta",
    );

    // 空 payload 也应完成一次 ACK / 消息。
    const emptyReceipt = await sender.sendLarge(bob.user.id, new Uint8Array(0));
    assert.equal(emptyReceipt.bytes, 0);
    assert.equal(emptyReceipt.chunks, 0);
    await waitFor(() => emptyMessages.length === 1);
    assert.equal(emptyMessages[0].data.byteLength, 0);
    assert.equal(emptyMessages[0].large, true);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => sender.sendLarge(bob.user.id, new Uint8Array(10), {
        signal: aborted.signal,
      }),
      (err) => err.code === "transfer-aborted",
    );

    const abortInFlight = new AbortController();
    const inFlight = sender.sendLarge(bob.user.id, new Uint8Array(1024 * 1024), {
      signal: abortInFlight.signal,
      timeout: 5000,
    });
    abortInFlight.abort();
    await assert.rejects(inFlight, (err) => err.code === "transfer-aborted");

    // Bob 没有打开这个 appId：begin 会被 Core 丢弃，发送端等待 ACK 超时。
    const orphan = alice.user.openApp("large-no-receiver", {
      storage: new MemoryStorage(),
    });
    await assert.rejects(
      () => orphan.sendLarge(bob.user.id, new Uint8Array(100), { timeout: 120 }),
      (err) => err.code === "transfer-timeout",
    );
  } finally {
    alice.user.close();
    bob.user.close();
  }
});
