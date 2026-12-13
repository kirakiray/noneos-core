import test from "node:test";
import assert from "node:assert/strict";

import {
  createIdentity,
  identityFromKeys,
  identityToJSON,
  verifySignature,
} from "../../nos/peer/identity/identity.js";
import { authenticateTransport, authMessage, AUTH_DOMAIN } from "../../nos/peer/auth.js";

test("identity generates stable userId and verifies signatures", async () => {
  const identity = await createIdentity();
  assert.match(identity.userId, /^[0-9a-f]{64}$/);

  const signature = await identity.sign("challenge-1");
  assert.equal(await verifySignature(identity.publicKey, "challenge-1", signature), true);
  assert.equal(await verifySignature(identity.publicKey, "challenge-2", signature), false);

  const restored = await identityFromKeys(identityToJSON(identity));
  assert.equal(restored.userId, identity.userId);
  assert.equal(
    await verifySignature(restored.publicKey, "challenge-1", await restored.sign("challenge-1")),
    true,
  );
});

class FakeAuthTransport {
  constructor() {
    this.sent = [];
    this.handler = null;
    this.closeHandler = null;
    this.closed = false;
  }
  onMessage(handler) {
    this.handler = handler;
    return () => {
      if (this.handler === handler) this.handler = null;
    };
  }
  onClose(handler) {
    this.closeHandler = handler;
    return () => {};
  }
  async send(data) {
    this.sent.push(data);
  }
  deliver(data) {
    this.handler?.(data);
  }
  close() {
    this.closed = true;
    this.closeHandler?.();
  }
}

test("authenticateTransport signs the domain-separated challenge", async () => {
  const identity = await createIdentity();
  const transport = new FakeAuthTransport();
  const pending = authenticateTransport({ transport, identity, timeout: 1000 });

  transport.deliver(JSON.stringify({ type: "challenge", challenge: "abc123" }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(transport.sent.length, 1);

  const auth = JSON.parse(transport.sent[0]);
  assert.equal(auth.type, "auth");
  assert.equal(auth.userId, identity.userId);
  assert.equal(auth.publicKey, identity.publicKey);

  // 域分离签名：客户端必须签 `AUTH_DOMAIN|challenge`，而不是 challenge 原文。
  const prefixed = authMessage("abc123");
  assert.match(prefixed, new RegExp(`^${AUTH_DOMAIN}\\|abc123$`));
  assert.equal(
    await verifySignature(identity.publicKey, prefixed, auth.signature),
    true,
  );
  // 签名 oracle 回归：对 challenge 原文的"签名"必须验证失败——
  // 否则恶意服务端可以让客户端对任意字符串（如伪造的 Store 记录载荷）签名。
  assert.equal(
    await verifySignature(identity.publicKey, "abc123", auth.signature),
    false,
  );

  transport.deliver(JSON.stringify({ type: "ready" }));
  await pending;
  assert.equal(transport.closed, false);
});

test("authenticateTransport times out when no challenge arrives", async () => {
  const identity = await createIdentity();
  const transport = new FakeAuthTransport();
  await assert.rejects(
    authenticateTransport({ transport, identity, timeout: 100 }),
    /auth timeout/,
  );
});
