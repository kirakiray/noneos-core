import test from "node:test";
import assert from "node:assert/strict";

import { SecureLink } from "../../nos/old-peer/links/secure-link.js";
import { createFakeLinkPair } from "./helpers/fake-link.js";
import { createIdentity } from "../../nos/old-peer/identity.js";
import { lookupPublicKey } from "../../nos/old-peer/public-keys.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, timeout = 4000) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error("waitFor timeout");
    await delay(5);
  }
};

const createKeys = async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const keys = new Map([
    [alice.userId, alice.publicKey],
    [bob.userId, bob.publicKey],
  ]);
  return { alice, bob, keys };
};

const createSecurePair = ({ alice, bob, keys, helloInterval = 0 }) => {
  const [linkA, linkB] = createFakeLinkPair();
  const sent = [];
  const originalSend = linkA.send.bind(linkA);
  linkA.send = async (frame) => {
    sent.push(frame.slice());
    return originalSend(frame);
  };
  const a = new SecureLink({
    link: linkA,
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey: async (id) => keys.get(id),
    helloInterval,
  });
  const b = new SecureLink({
    link: linkB,
    identity: bob,
    remoteId: alice.userId,
    resolvePublicKey: async (id) => keys.get(id),
    helloInterval,
  });
  return { a, b, linkA, linkB, sent };
};

test("SecureLink handshakes and carries sealed frames", async () => {
  const { alice, bob, keys } = await createKeys();
  const { a, b, sent } = createSecurePair({ alice, bob, keys });
  const received = [];
  b.onFrame((frame) => received.push(frame));

  await waitFor(() => a.ready && b.ready);
  await a.send(encoder.encode("hello-secret"));
  await waitFor(() => received.length === 1);

  assert.equal(decoder.decode(received[0]), "hello-secret");
  const sealed = sent.filter((frame) => frame[0] === 1);
  assert.equal(sealed.length, 1);
  assert.equal(decoder.decode(sealed[0]).includes("hello-secret"), false);
  assert.ok(sealed[0].byteLength > encoder.encode("hello-secret").byteLength);

  a.close();
  b.close();
});

test("SecureLink queues frames sent before the handshake finishes", async () => {
  const { alice, bob, keys } = await createKeys();
  const { a, b } = createSecurePair({ alice, bob, keys, helloInterval: 0 });
  const received = [];
  b.onFrame((frame) => received.push(frame));

  await a.send(encoder.encode("queued"));
  await waitFor(() => received.length === 1);
  assert.equal(decoder.decode(received[0]), "queued");

  a.close();
  b.close();
});

test("SecureLink rejects tampered ciphertext", async () => {
  const { alice, bob, keys } = await createKeys();
  const { a, b, linkA, linkB } = createSecurePair({ alice, bob, keys, helloInterval: 0 });
  const received = [];
  b.onFrame((frame) => received.push(frame));
  await waitFor(() => a.ready && b.ready);

  // 拦截真实发送，只把篡改后的帧注入对端。
  const captured = [];
  linkA.send = async (frame) => {
    captured.push(frame.slice());
  };
  await a.send(encoder.encode("tamper-me"));
  await delay(20);
  assert.equal(captured.length, 1);

  const tampered = captured[0].slice();
  tampered[tampered.length - 1] ^= 0xff;
  linkB._receive(tampered);
  await delay(50);
  assert.equal(received.length, 0);

  a.close();
  b.close();
});

test("SecureLink keeps its key when the underlying link is replaced", async () => {
  const { alice, bob, keys } = await createKeys();
  const { a, b } = createSecurePair({ alice, bob, keys, helloInterval: 0 });
  const received = [];
  b.onFrame((frame) => received.push(frame));
  await waitFor(() => a.ready && b.ready);

  // 模拟 RTC 切换：两端换成另一对底层链路，握手密钥保持不变。
  const [nextA, nextB] = createFakeLinkPair();
  a.replaceLink(nextA);
  b.replaceLink(nextB);

  await a.send(encoder.encode("after-switch"));
  await waitFor(() => received.length === 1);
  assert.equal(decoder.decode(received[0]), "after-switch");

  a.close();
  b.close();
});

test("SecureLink rejects frames replayed from an old session", async () => {
  const { alice, bob, keys } = await createKeys();
  const first = createSecurePair({ alice, bob, keys, helloInterval: 0 });
  await waitFor(() => first.a.ready && first.b.ready);

  const captured = [];
  first.linkA.send = async (frame) => {
    captured.push(frame.slice());
  };
  await first.a.send(encoder.encode("old-session-secret"));
  await delay(20);
  assert.equal(captured.length, 1);
  first.a.close();
  first.b.close();

  const second = createSecurePair({ alice, bob, keys, helloInterval: 0 });
  const received = [];
  second.b.onFrame((frame) => received.push(frame));
  await waitFor(() => second.a.ready && second.b.ready);

  second.linkB._receive(captured[0].slice());
  await delay(50);
  assert.equal(received.length, 0);

  second.a.close();
  second.b.close();
});

test("SecureLink ignores a hello with an invalid signature", async () => {
  const { alice, bob, keys } = await createKeys();
  const [linkA, linkB] = createFakeLinkPair();
  const captured = [];
  linkA.send = async (frame) => {
    captured.push(frame.slice());
  };

  const a = new SecureLink({
    link: linkA,
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey: async (id) => keys.get(id),
    helloInterval: 0,
  });
  const b = new SecureLink({
    link: linkB,
    identity: bob,
    remoteId: alice.userId,
    resolvePublicKey: async (id) => keys.get(id),
    helloInterval: 0,
  });

  await waitFor(() => captured.length === 1);
  const hello = JSON.parse(decoder.decode(captured[0].subarray(1)));
  const tamperedHello = {
    ...hello,
    signature: `${hello.signature.slice(0, -4)}AAAA`,
  };
  const json = encoder.encode(JSON.stringify(tamperedHello));
  const frame = new Uint8Array(1 + json.byteLength);
  frame[0] = 0;
  frame.set(json, 1);

  linkB._receive(frame);
  await delay(50);
  assert.equal(b.ready, false);

  // 真正的 hello 仍然可以被接受，单次坏帧不锁死握手。
  linkB._receive(captured[0].slice());
  await waitFor(() => b.ready);

  a.close();
  b.close();
});

test("SecureLink refuses a public key that does not match userId", async () => {
  const { alice, bob, keys } = await createKeys();
  const attacker = await createIdentity();
  const [linkA, linkB] = createFakeLinkPair();
  const a = new SecureLink({
    link: linkA,
    identity: alice,
    remoteId: bob.userId,
    resolvePublicKey: async (id) => keys.get(id),
    helloInterval: 0,
  });
  const b = new SecureLink({
    link: linkB,
    identity: bob,
    remoteId: alice.userId,
    // 中继把 Alice 的公钥换成攻击者的公钥
    resolvePublicKey: async () => attacker.publicKey,
    helloInterval: 0,
  });

  await waitFor(() => a.ready);
  await delay(100);
  assert.equal(b.ready, false);

  a.close();
  b.close();
});

test("lookupPublicKey rejects a substituted public key", async () => {
  const { alice, bob } = await createKeys();
  const makeTransport = (publicKey) => ({
    handler: null,
    onText(handler) {
      this.handler = handler;
      return () => {
        this.handler = null;
      };
    },
    async send(text) {
      const request = JSON.parse(text);
      queueMicrotask(() => {
        this.handler?.(JSON.stringify({
          type: "pubkey",
          requestId: request.requestId,
          userId: request.userId,
          publicKey,
        }));
      });
    },
  });

  await assert.rejects(
    lookupPublicKey({ transport: makeTransport(bob.publicKey), userId: alice.userId }),
    /does not match userId/,
  );
  assert.equal(
    await lookupPublicKey({ transport: makeTransport(alice.publicKey), userId: alice.userId }),
    alice.publicKey,
  );
});
