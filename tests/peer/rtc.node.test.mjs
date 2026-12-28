import test from "node:test";
import assert from "node:assert/strict";

import { RtcLeader } from "../../nos/peer/rtc/rtc.js";

const bytes = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);
const waitFor = async (predicate, timeout = 3000) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

class FakeChannel {
  constructor() {
    this.readyState = "connecting";
    this.binaryType = "blob";
    this.sent = [];
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = "closed";
    this.onclose?.();
  }
  _open() {
    this.readyState = "open";
    this.onopen?.();
  }
  _message(data) {
    this.onmessage?.({ data });
  }
}

class FakePeerConnection {
  static instances = [];
  static reset() {
    FakePeerConnection.instances = [];
  }
  constructor(config) {
    this.config = config;
    this.connectionState = "new";
    this.localDescription = null;
    this.remoteDescription = null;
    this.channels = [];
    this.ondatachannel = null;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    FakePeerConnection.instances.push(this);
  }
  createDataChannel() {
    const channel = new FakeChannel();
    this.channels.push(channel);
    return channel;
  }
  async createOffer() {
    return { type: "offer", sdp: "fake-offer" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "fake-answer" };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }
  async addIceCandidate() {}
  close() {
    this.connectionState = "closed";
  }
}

test("RtcLeader exchanges offer/answer and moves frames over DataChannel", async () => {
  FakePeerConnection.reset();
  const outA = [];
  const outB = [];
  const leaderA = new RtcLeader({
    localId: "alice",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: (m) => {
      outA.push(m);
      if (m.type === "rtc-signal") leaderB.handleSignal("alice", m.signal);
    },
  });
  const leaderB = new RtcLeader({
    localId: "bob",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: (m) => {
      outB.push(m);
      if (m.type === "rtc-signal") leaderA.handleSignal("bob", m.signal);
    },
  });

  leaderA.open("bob");
  leaderB.open("alice");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(outA.some((m) => m.type === "rtc-signal" && m.signal.kind === "offer"));
  assert.ok(outB.some((m) => m.type === "rtc-signal" && m.signal.kind === "answer"));

  const pcA = FakePeerConnection.instances[0];
  const pcB = FakePeerConnection.instances[1];
  assert.equal(pcA.remoteDescription?.type, "answer");
  assert.equal(pcB.remoteDescription?.type, "offer");
  assert.deepEqual(
    pcA.config.iceServers.map((item) => item.urls),
    ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"],
  );

  const channelA = pcA.channels[0];
  const channelB = new FakeChannel();
  pcB.ondatachannel({ channel: channelB });
  channelA._open();
  channelB._open();

  assert.ok(outA.some((m) => m.type === "rtc-state" && m.state === "connected"));
  assert.ok(outB.some((m) => m.type === "rtc-state" && m.state === "connected"));

  leaderA.sendFrame("bob", bytes("to-b"));
  assert.equal(text(channelA.sent[0]), "to-b");

  channelB._message(bytes("to-a"));
  assert.ok(outB.some((m) => m.type === "rtc-frame" && text(m.frame) === "to-a"));

  leaderA.close();
  leaderB.close();
});

test("RtcLeader drops a closed peer so a later open creates a fresh PC", async () => {
  FakePeerConnection.reset();
  const leader = new RtcLeader({
    localId: "alice",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: () => {},
  });

  leader.open("bob");
  const first = FakePeerConnection.instances[0];
  first.connectionState = "failed";
  first.onconnectionstatechange?.();

  // 失败的 PC 被丢弃：再次 open 必须创建全新实例。
  leader.open("bob");
  assert.ok(FakePeerConnection.instances.length >= 2, "a fresh PC must be created");
  assert.notEqual(FakePeerConnection.instances.at(-1), first);
  leader.close();
});

test("RtcLeader close() releases every peer connection", async () => {
  FakePeerConnection.reset();
  const leader = new RtcLeader({
    localId: "alice",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: () => {},
  });
  leader.open("bob");
  leader.open("carol");
  assert.equal(FakePeerConnection.instances.length, 2);

  leader.close();
  for (const pc of FakePeerConnection.instances) {
    assert.equal(pc.connectionState, "closed");
  }
});

test("RtcLeader fragments oversized frames when SCTP limit is small and reassembles", async () => {
  FakePeerConnection.reset();
  const outA = [];
  const outB = [];
  const leaderA = new RtcLeader({
    localId: "alice",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: (m) => {
      outA.push(m);
      if (m.type === "rtc-signal") leaderB.handleSignal("alice", m.signal);
    },
  });
  const leaderB = new RtcLeader({
    localId: "bob",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: (m) => {
      outB.push(m);
      if (m.type === "rtc-signal") leaderA.handleSignal("bob", m.signal);
    },
  });
  leaderA.open("bob");
  leaderB.open("alice");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pcA = FakePeerConnection.instances[0];
  const pcB = FakePeerConnection.instances[1];
  const channelA = pcA.channels[0];
  const channelB = new FakeChannel();
  pcB.ondatachannel({ channel: channelB });
  channelA._open();
  channelB._open();
  channelA.sent = [];

  const big = new Uint8Array(40 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  leaderA.sendFrame("bob", big);

  // FakePeerConnection 没有协商 sctp.maxMessageSize，按保守 16 KiB 分片。
  assert.ok(channelA.sent.length > 1, "frame should be fragmented");
  for (const fragment of channelA.sent) {
    assert.equal(fragment[0], 0xf1);
    assert.equal(fragment[1], 1);
    assert.ok(fragment.byteLength <= 16 * 1024);
  }
  assert.equal(outB.filter((m) => m.type === "rtc-frame").length, 0);
  for (const fragment of channelA.sent) channelB._message(fragment);
  const received = outB.filter((m) => m.type === "rtc-frame");
  assert.equal(received.length, 1);
  assert.equal(received[0].frame.byteLength, big.byteLength);
  assert.deepEqual([...received[0].frame], [...big]);

  // 协商到较大 maxMessageSize 后，同尺寸帧不再分片。
  pcA.sctp = { maxMessageSize: 128 * 1024 };
  channelA.sent = [];
  leaderA.sendFrame("bob", big.subarray(0, 40 * 1024));
  assert.equal(channelA.sent.length, 1);
  leaderA.close();
  leaderB.close();
});
