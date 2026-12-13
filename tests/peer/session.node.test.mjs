import test from "node:test";
import assert from "node:assert/strict";

import {
  FrameFlags,
  FrameType,
  decodeFrame,
  encodeFrame,
} from "../../nos/peer/protocol/framing.js";
import { ReorderBuffer } from "../../nos/peer/protocol/reorder-buffer.js";
import { PeerSession } from "../../nos/peer/protocol/session.js";
import { FakeLink, createFakeLinkPair } from "./helpers/fake-link.js";

class FakeTimers {
  constructor() {
    this.now = 0;
    this.tasks = new Map();
    this.nextId = 1;
  }
  setTimeout(fn, ms) {
    const id = this.nextId++;
    this.tasks.set(id, { fn, at: this.now + ms });
    return id;
  }
  clearTimeout(id) {
    this.tasks.delete(id);
  }
  advance(ms) {
    this.now += ms;
    for (const [id, task] of [...this.tasks]) {
      if (task.at <= this.now) {
        this.tasks.delete(id);
        task.fn();
      }
    }
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("frame roundtrip and invalid frames", () => {
  const payload = new TextEncoder().encode("hello");
  const bytes = encodeFrame({
    type: FrameType.DATA,
    flags: FrameFlags.RELIABLE,
    seq: 7,
    ack: 3,
    payload,
  });
  const decoded = decodeFrame(bytes);
  assert.equal(decoded.type, FrameType.DATA);
  assert.equal(decoded.seq, 7);
  assert.equal(decoded.ack, 3);
  assert.equal(new TextDecoder().decode(decoded.payload), "hello");

  const badVersion = bytes.slice();
  badVersion[0] = 99;
  assert.throws(() => decodeFrame(badVersion), /version/);
  assert.throws(() => decodeFrame(bytes.slice(0, 8)), /too short/);
});

test("reorder buffer delivers in order and drops duplicates", () => {
  const reorder = new ReorderBuffer({ windowSize: 8 });
  const payload = (n) => new Uint8Array([n]);

  assert.equal(reorder.accept(2, payload(2)).status, "buffered");
  const first = reorder.accept(1, payload(1));
  assert.equal(first.status, "deliver");
  assert.deepEqual(first.messages.map((m) => m.seq), [1, 2]);
  assert.equal(reorder.accept(1, payload(1)).status, "duplicate");
  assert.equal(reorder.accept(99, payload(99)).status, "out-of-window");
  assert.equal(reorder.receivedThrough, 2);
});

test("reliable send resolves after ack and delivers once", async () => {
  const [linkA, linkB] = createFakeLinkPair();
  const sessionA = new PeerSession({ link: linkA, ackTimeout: 100 }).start();
  const sessionB = new PeerSession({ link: linkB, ackTimeout: 100 }).start();

  const received = [];
  sessionB.onMessage((payload, meta) => {
    received.push({ text: new TextDecoder().decode(payload), seq: meta.seq });
  });

  const result = await sessionA.send(new TextEncoder().encode("hello"));
  await tick();

  assert.deepEqual(result, { seq: 1, acked: true, attempts: 1 });
  assert.deepEqual(received, [{ text: "hello", seq: 1 }]);
  assert.equal(sessionA.pendingCount, 0);
});

test("lost packet is retransmitted and duplicate delivery is suppressed", async () => {
  const timersA = new FakeTimers();
  const timersB = new FakeTimers();
  const [linkA, linkB] = createFakeLinkPair();
  const sessionA = new PeerSession({
    link: linkA,
    ackTimeout: 100,
    maxRetries: 2,
    timers: timersA,
  }).start();
  const sessionB = new PeerSession({ link: linkB, timers: timersB }).start();

  const received = [];
  sessionB.onMessage((payload, meta) => received.push(meta.seq));

  linkA.dropNext = 1;
  linkA.duplicateNext = 2;
  const pending = sessionA.send(new TextEncoder().encode("retry"));
  await tick();
  assert.equal(sessionA.pendingCount, 1);

  timersA.advance(100);
  const result = await pending;

  assert.equal(result.acked, true);
  assert.equal(result.attempts, 2);
  assert.deepEqual(received, [1]);
});

test("ack timeout rejects after max retries and close clears outbox", async () => {
  const timers = new FakeTimers();
  const link = new FakeLink();
  const session = new PeerSession({
    link,
    ackTimeout: 100,
    maxRetries: 0,
    timers,
  }).start();

  const pending = session.send(new TextEncoder().encode("lost"));
  await tick();
  timers.advance(100);
  await assert.rejects(pending, /ack timeout/);
  assert.equal(session.pendingCount, 0);

  const closing = session.send(new TextEncoder().encode("close"));
  session.close("test close");
  await assert.rejects(closing, /closed|test close/);
  assert.equal(session.state, "closed");
});

test("maxInflight applies backpressure to queued sends", async () => {
  const timers = new FakeTimers();
  const link = new FakeLink();
  const session = new PeerSession({
    link,
    ackTimeout: 100,
    maxInflight: 1,
    heartbeatInterval: 0,
    timers,
  }).start();

  const first = session.send(new TextEncoder().encode("first"));
  await tick();
  const second = session.send(new TextEncoder().encode("second"));
  await tick();
  assert.equal(session.pendingCount, 1);

  session.close("test close");
  await assert.rejects(first, /test close/);
  await assert.rejects(second, /test close/);
});

test("replaceLink resends unacked messages with the same seq", async () => {
  const timersA = new FakeTimers();
  const [linkA] = createFakeLinkPair();
  const sessionA = new PeerSession({
    link: linkA,
    ackTimeout: 100,
    maxRetries: 2,
    timers: timersA,
  }).start();

  // 对端不存在：第一条不会被 ACK
  const pending = sessionA.send(new TextEncoder().encode("move"));
  await tick();
  assert.equal(sessionA.pendingCount, 1);

  const [linkA2, linkB2] = createFakeLinkPair();
  const sessionB2 = new PeerSession({ link: linkB2 }).start();
  const received = [];
  sessionB2.onMessage((_, meta) => received.push(meta.seq));

  sessionA.replaceLink(linkA2);
  const result = await pending;

  assert.equal(result.seq, 1);
  assert.deepEqual(received, [1]);
});

test("PeerSession ping measures RTT over the current link", async () => {
  const [linkA, linkB] = createFakeLinkPair();
  const sessionA = new PeerSession({ link: linkA, ackTimeout: 100 }).start();
  const sessionB = new PeerSession({ link: linkB, ackTimeout: 100 }).start();

  const rtt = await sessionA.ping({ timeout: 500 });
  assert.ok(rtt >= 0);
  assert.equal(sessionA.rtt, rtt);

  sessionA.close();
  sessionB.close();
});

test("resync rejects in-flight sends and restarts the sequence space", async () => {
  const timers = new FakeTimers();
  const [linkA, linkB] = createFakeLinkPair();
  const sender = new PeerSession({ link: linkA, ackTimeout: 10, maxRetries: 5, timers }).start();

  const first = sender.send(new TextEncoder().encode("old-epoch-1"));
  const second = sender.send(new TextEncoder().encode("old-epoch-2"));
  assert.equal(sender.pendingCount, 2);

  // 密钥轮换：丢弃未确认发送并重置序号。
  sender.resync();
  await assert.rejects(() => first, /resynced/);
  await assert.rejects(() => second, /resynced/);
  assert.equal(sender.pendingCount, 0);
  assert.equal(sender.receivedThrough, 0);

  // 新序号从 1 重新开始（通过 ACK 回执可观察）。
  const [echoIn, echoOut] = createFakeLinkPair();
  echoIn.attachPeer(echoOut);
  echoOut.attachPeer(echoIn);
  const echo = new PeerSession({ link: echoIn, timers }).start();
  const acked = [];
  echo.onMessage((payload, { seq }) => acked.push(seq));
  sender.replaceLink(echoOut);
  const receipt = await sender.send(new TextEncoder().encode("new-epoch-1"));
  assert.equal(receipt.seq, 1);
  assert.equal(acked[acked.length - 1], 1);
});
