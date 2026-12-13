import test from "node:test";
import assert from "node:assert/strict";

import { createIdentity } from "../../nos/peer/identity/identity.js";
import { SecureLink } from "../../nos/peer/protocol/secure-link.js";
import { FakeLink } from "./helpers/fake-link.js";
import { waitFor } from "./helpers/memory-storage.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

/** 包装链路：记录发往 inner 的帧（用于捕获 hello 字节做重放）。 */
class TapLink {
  #inner;
  #log;

  constructor(inner, log) {
    this.#inner = inner;
    this.#log = log;
  }

  get state() {
    return this.#inner.state;
  }

  onFrame(handler) {
    return this.#inner.onFrame(handler);
  }

  onClose(handler) {
    return this.#inner.onClose?.(handler);
  }

  send(frame) {
    this.#log.push(frame.slice());
    return this.#inner.send(frame);
  }

  close() {
    return this.#inner.close?.();
  }
}

/** 组装一对完成握手的 SecureLink（共享身份解析表与 hello 重放缓存）。 */
const createSecurePair = async ({
  alice = null,
  bob = null,
} = {}) => {
  alice ??= await createIdentity();
  bob ??= await createIdentity();

  const keys = new Map([
    [alice.userId, alice.publicKey],
    [bob.userId, bob.publicKey],
  ]);
  const seenHellos = new Set();
  const resolvePublicKey = async (peerId) => keys.get(peerId) ?? null;
  const isReplayedHello = (ephemeral) => seenHellos.has(ephemeral);

  const la = new FakeLink({ name: "a" });
  const lb = new FakeLink({ name: "b" });
  la.attachPeer(lb);
  lb.attachPeer(la);

  const handshakes = { alice: [], bob: [] };
  const record = (side) => (info) => {
    handshakes[side].push(info);
    if (info.ephemeralPublicKey) seenHellos.add(info.ephemeralPublicKey);
  };
  const a = new SecureLink({
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey,
    isReplayedHello,
    onHandshake: record("alice"),
    helloInterval: 0,
  });
  const b = new SecureLink({
    identity: bob,
    remoteId: alice.userId,
    resolvePublicKey,
    isReplayedHello,
    onHandshake: record("bob"),
    helloInterval: 0,
  });
  a.addLink(la);
  b.addLink(lb);
  await Promise.all([a.waitReady(), b.waitReady()]);

  return { alice, bob, a, b, la, lb, seenHellos, handshakes, keys, resolvePublicKey };
};

test("SecureLink completes handshake and seals whole frames on both sides", async () => {
  const { a, b } = await createSecurePair();

  const received = [];
  b.onFrame((frame) => received.push(dec(frame)));
  await a.send(enc("secret"));
  await waitFor(() => received.length > 0);

  assert.deepEqual(received, ["secret"]);
  assert.equal(a.ready, true);
  assert.equal(b.ready, true);
});

test("SecureLink works in both directions over the initial link", async () => {
  const { a, b } = await createSecurePair();

  assert.ok(a.primary, "sender should have a primary link");
  assert.ok(b.primary, "receiver should have a primary link");

  const back = [];
  a.onFrame((frame) => back.push(dec(frame)));
  await b.send(enc("pong"));
  await waitFor(() => back.length > 0);
  assert.deepEqual(back, ["pong"]);
});

test("SecureLink rotates keys when the peer rebuilds its session", async () => {
  const {
    alice, bob, b, seenHellos, handshakes, resolvePublicKey,
  } = await createSecurePair();
  assert.equal(handshakes.bob.filter((info) => info.rotated).length, 0);

  // 对端（alice）重建会话：新 SecureLink、新临时密钥、新链路。
  const na = new FakeLink({ name: "a2" });
  const nb = new FakeLink({ name: "b2" });
  na.attachPeer(nb);
  nb.attachPeer(na);
  b.addLink(nb);

  const a2 = new SecureLink({
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey,
    helloInterval: 0,
  });
  a2.addLink(na);
  await a2.waitReady();

  // b 应当检测到新 hello（新临时公钥）并就地轮换密钥。
  await waitFor(() => handshakes.bob.some((info) => info.rotated));
  assert.ok(seenHellos.size >= 2, "both epoch hellos should be recorded");

  // 新密钥的帧正常到达；旧密钥的帧被丢弃。
  const received = [];
  b.onFrame((frame) => received.push(dec(frame)));
  await a2.send(enc("fresh-epoch"));
  await waitFor(() => received.includes("fresh-epoch"));
});

test("SecureLink rejects replayed hello frames", async () => {
  const {
    alice, bob, b, seenHellos, handshakes, resolvePublicKey,
  } = await createSecurePair();

  // 1) 捕获 epoch-2 的 hello 字节：让 alice 重建会话（与轮换测试相同手法），
  //    新 hello 经 TapLink 发出并被捕获。
  const captured = [];
  const tapInner = new FakeLink({ name: "a2" });
  const far = new FakeLink({ name: "b2" });
  tapInner.attachPeer(far);
  far.attachPeer(tapInner);
  const tap = new TapLink(tapInner, captured);
  b.addLink(far);

  const a2 = new SecureLink({
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey,
    helloInterval: 0,
  });
  a2.addLink(tap);
  await a2.waitReady();
  await waitFor(() => handshakes.bob.some((info) => info.rotated));

  const hello2 = captured.find((frame) => frame[0] === 0);
  assert.ok(hello2, "expected to capture an epoch-2 hello frame");
  const rotationsAfterRotation = handshakes.bob.filter((info) => info.rotated).length;
  assert.equal(rotationsAfterRotation, 1);

  // 2) 重放 epoch-2 的 hello：临时公钥已在缓存 → 拒绝，不再轮换。
  b.receive(hello2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    handshakes.bob.filter((info) => info.rotated).length,
    rotationsAfterRotation,
    "replayed hello must not rotate the key again",
  );
  assert.ok(seenHellos.size >= 2);

  // 3) 重放后链路仍然健康：新密钥帧照常到达。
  const received = [];
  b.onFrame((frame) => received.push(dec(frame)));
  await a2.send(enc("still-alive"));
  await waitFor(() => received.includes("still-alive"));
});

test("SecureLink send rejects on handshake outbox overflow instead of resolving", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const keys = new Map([
    [alice.userId, alice.publicKey],
    [bob.userId, bob.publicKey],
  ]);
  const la = new FakeLink({ name: "a" });
  const lb = new FakeLink({ name: "b" });
  la.attachPeer(lb);
  lb.attachPeer(la);

  const link = new SecureLink({
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey: async (peerId) => keys.get(peerId) ?? null,
    helloInterval: 0,
  });
  link.addLink(la);

  const promises = [];
  for (let index = 0; index < 200; index++) {
    promises.push(link.send(enc(`m${index}`)).catch((err) => err));
  }
  const results = await Promise.all(promises);
  const rejected = results.filter((value) => value instanceof Error);
  assert.ok(rejected.length > 0, "overflow sends should reject");
  assert.match(rejected[0].message, /overflow/);
  link.close();
});

test("SecureLink close rejects waitReady and stops delivering", async () => {
  const { a } = await createSecurePair();
  a.close("test");
  assert.equal(a.state, "closed");
  await assert.rejects(() => a.waitReady(), /closed/);
  await assert.rejects(() => a.send(enc("x")), /closed/);
});

test("SecureLink drops tampered ciphertext without delivering it", async () => {
  const { a, b } = await createSecurePair();

  // 给 a 挂一条被拦截的链路并切为主链路，捕获外发密文。
  const captured = [];
  const inner = new FakeLink({ name: "a-tap" });
  const far = new FakeLink({ name: "b-tap" });
  inner.attachPeer(far);
  far.attachPeer(inner);
  const tap = new TapLink(inner, captured);
  a.addLink(tap);
  a.setPrimary(tap);
  // far 链路接到 b：a 经 tap 发出的帧由 b 解密（与会话密钥一致）。
  b.addLink(far);

  await a.send(enc("intact"));
  await waitFor(() => captured.length > 0);

  const corrupted = captured[0].slice();
  corrupted[corrupted.length - 1] ^= 0xff;
  const received = [];
  b.onFrame((frame) => received.push(dec(frame)));
  b.receive(corrupted);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await a.send(enc("still-intact"));
  await waitFor(() => received.includes("still-intact"));
});

test("SecureLink ignores a hello with an invalid signature", async () => {
  const { alice, bob, b, handshakes } = await createSecurePair();

  // 用 bob 自己的身份伪造一个"来自 alice"的 hello：签名验证必须拒绝。
  const forged = {
    type: "hello",
    from: alice.userId,
    to: bob.userId,
    nonce: "forged-nonce",
    ephemeralPublicKey: "forged-key",
  };
  forged.signature = await bob.sign(`${"noneos-peer-secure-link-v1"}|hello|${forged.from}|${forged.to}|${forged.nonce}|${forged.ephemeralPublicKey}`);

  const frame = new Uint8Array(1 + new TextEncoder().encode(JSON.stringify(forged)).byteLength);
  frame[0] = 0;
  frame.set(new TextEncoder().encode(JSON.stringify(forged)), 1);
  b.receive(frame);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(handshakes.bob.length, 1, "forged hello must not trigger a handshake");
  assert.equal(b.ready, true);
});

test("SecureLink refuses a public key that does not match userId", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const impostor = await createIdentity();
  const la = new FakeLink({ name: "a" });
  const lb = new FakeLink({ name: "b" });
  la.attachPeer(lb);
  lb.attachPeer(la);

  // resolvePublicKey 返回"冒名者"的公钥：userId 哈希对不上 → 握手必须失败。
  const link = new SecureLink({
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey: async () => impostor.publicKey,
    helloInterval: 10,
    helloRetries: 1,
  });
  link.addLink(la);

  const closed = new Promise((resolve) => link.onClose((reason) => resolve(reason)));
  assert.equal(await closed, "handshake timeout");
});

test("SecureLink keeps its key when additional links are added", async () => {
  const { a, b } = await createSecurePair();

  // 多链路挂载不得影响既有会话密钥：第二条链路加进来后，主链路帧照常解密。
  const extraA = new FakeLink({ name: "a-extra" });
  const extraB = new FakeLink({ name: "b-extra" });
  extraA.attachPeer(extraB);
  extraB.attachPeer(extraA);
  b.addLink(extraB);
  a.addLink(extraA);

  const received = [];
  b.onFrame((frame) => received.push(dec(frame)));
  await a.send(enc("same-key"));
  await waitFor(() => received.includes("same-key"));
});
