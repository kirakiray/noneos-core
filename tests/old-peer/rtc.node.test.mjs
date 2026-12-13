import test from "node:test";
import assert from "node:assert/strict";

import { RtcLeader } from "../../nos/old-peer/rtc/leader.js";
import { PeerHub } from "../../nos/old-peer/hub/hub.js";
import { RelayMux } from "../../nos/old-peer/relay/mux.js";
import { createIdentity } from "../../nos/old-peer/identity.js";

const bytes = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);
const tick = () => new Promise((resolve) => setImmediate(resolve));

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
  FakePeerConnection.instances = [];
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
  assert.deepEqual(
    pcA.config.iceServers.map((item) => item.urls),
    ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"],
  );
  assert.equal(pcA.remoteDescription.type, "answer");
  assert.equal(pcB.remoteDescription.type, "offer");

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
});

class FakePort {
  constructor() {
    this.messages = [];
    this.onmessage = null;
  }
  postMessage(message) {
    this.messages.push(message);
  }
  start() {}
  close() {}
  receive(message) {
    this.onmessage?.({ data: message });
  }
}

class FakeTransport {
  constructor() {
    this.state = "open";
    this.messageHandler = null;
    this.closeHandler = null;
    this.peer = null;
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
  const a = new FakeTransport();
  const b = new FakeTransport();
  a.attach(b);
  b.attach(a);
  return [a, b];
};

/** 把 A 的 leader 发出的 rtc-frame 投递到 B 的 hub，模拟 leader 标签页。 */
const bridgeRtcFrames = (fromPort, toPort, fromPeerId) => {
  const original = fromPort.postMessage.bind(fromPort);
  fromPort.postMessage = (message) => {
    original(message);
    if (message.type === "rtc-frame") {
      toPort.receive({ type: "rtc-frame", peerId: fromPeerId, frame: message.frame });
    }
  };
};

test("PeerHub switches to RTC proxy and back on close", async () => {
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
  const hubA = new PeerHub({ mux: muxA, identity: alice, resolvePublicKey });
  const hubB = new PeerHub({ mux: muxB, identity: bob, resolvePublicKey });

  const leaderA = new FakePort();
  const leaderB = new FakePort();
  hubA.registerPort(leaderA);
  hubB.registerPort(leaderB);

  await hubA.send(bob.userId, bytes("relay-first"));
  hubA.requestRtc(bob.userId);
  hubB.requestRtc(alice.userId);
  await waitFor(() =>
    leaderA.messages.some((m) => m.type === "rtc-open" && m.peerId === bob.userId) &&
    leaderB.messages.some((m) => m.type === "rtc-open" && m.peerId === alice.userId),
  );

  bridgeRtcFrames(leaderA, leaderB, alice.userId);
  bridgeRtcFrames(leaderB, leaderA, bob.userId);
  leaderA.receive({ type: "rtc-state", peerId: bob.userId, state: "connected" });
  leaderB.receive({ type: "rtc-state", peerId: alice.userId, state: "connected" });
  await tick();

  const relayBeforeRtc = ta.sent.length;
  const receipt = await hubA.send(bob.userId, bytes("over-rtc"));
  assert.equal(receipt.acked, true);
  await waitFor(() =>
    leaderB.messages.some((m) => m.type === "message" && text(m.payload) === "over-rtc"),
  );
  assert.equal(
    leaderB.messages.find((m) => m.type === "message" && text(m.payload) === "over-rtc").via,
    "rtc",
  );
  // 切换后不应再走 Relay
  assert.equal(ta.sent.length, relayBeforeRtc);
  assert.ok(leaderA.messages.some((m) => m.type === "rtc-frame"));

  // RelayNode 语义：即使会话已升级 RTC，relayOnly 仍必须经过 Relay
  const relayFramesBefore = ta.sent.length;
  const rtcFramesBefore = leaderA.messages.filter((m) => m.type === "rtc-frame").length;
  await hubA.send(bob.userId, bytes("relay-only"), { relayOnly: true });
  await waitFor(() =>
    leaderB.messages.some((m) => m.type === "message" && text(m.payload) === "relay-only"),
  );
  assert.equal(
    leaderB.messages.find((m) => m.type === "message" && text(m.payload) === "relay-only").via,
    "relay",
  );
  assert.ok(ta.sent.length > relayFramesBefore);
  assert.equal(
    leaderA.messages.filter((m) => m.type === "rtc-frame").length,
    rtcFramesBefore,
  );

  // B 侧也走 RTC 回一帧
  await hubB.send(alice.userId, bytes("rtc-reply"));
  await waitFor(() =>
    leaderA.messages.some((m) => m.type === "message" && text(m.payload) === "rtc-reply"),
  );
  assert.equal(
    leaderA.messages.find((m) => m.type === "message" && text(m.payload) === "rtc-reply").via,
    "rtc",
  );

  // 关闭 RTC，回到 Relay
  leaderA.receive({ type: "rtc-state", peerId: bob.userId, state: "closed" });
  leaderB.receive({ type: "rtc-state", peerId: alice.userId, state: "closed" });
  await tick();
  const relayBeforeBack = ta.sent.length;
  await hubA.send(bob.userId, bytes("back-relay"));
  assert.ok(ta.sent.length > relayBeforeBack);
  await waitFor(() =>
    leaderB.messages.some((m) => m.type === "message" && text(m.payload) === "back-relay"),
  );
  assert.equal(
    leaderB.messages.find((m) => m.type === "message" && text(m.payload) === "back-relay").via,
    "relay",
  );

  hubA.close();
  hubB.close();
});

test("RtcLeader drops a closed peer so a later open creates a fresh PC", async () => {
  FakePeerConnection.instances = [];
  const leader = new RtcLeader({
    localId: "alice",
    RTCPeerConnectionImpl: FakePeerConnection,
    send: () => {},
  });
  leader.open("bob");
  assert.equal(FakePeerConnection.instances.length, 1);
  leader.closePeer("bob");
  leader.open("bob");
  assert.equal(FakePeerConnection.instances.length, 2);
  assert.notEqual(FakePeerConnection.instances[0], FakePeerConnection.instances[1]);
});
