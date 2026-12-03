import assert from "node:assert/strict";
import test from "node:test";
import { createIdentity } from "../../nos/peer/identity.js";
import { PeerCredential } from "../../nos/peer/credential.js";

test("PeerCredential issues a self-verifiable credential", async () => {
  const issuer = await createIdentity();
  const subject = await createIdentity();
  const credential = await PeerCredential.issue({
    issuer,
    subjectId: subject.userId ?? subject.id,
    appId: "noneos-blog",
    scopes: ["post:write", "badge:gold"],
    claims: { level: 3, name: "贡献者" },
    expiresAt: Date.now() + 60_000,
  });

  assert.equal(credential.type, "PeerCredential");
  assert.equal(credential.issuerId, issuer.userId ?? issuer.id);
  assert.equal(credential.issuerPublicKey, issuer.publicKey);
  assert.equal(credential.subjectId, subject.userId ?? subject.id);
  assert.ok(credential.signature);
  assert.equal(await PeerCredential.verify(credential), true);
  assert.equal(PeerCredential.hasScope(credential, "badge:gold"), true);
});

test("PeerCredential verifies embedded public key and rejects tampering", async () => {
  const issuer = await createIdentity();
  const credential = await PeerCredential.issue({
    issuer,
    subjectId: "subject-id",
    appId: "noneos-blog",
    scopes: ["post:write"],
  });

  const tampered = structuredClone(credential);
  tampered.claims = { admin: true };
  assert.equal(await PeerCredential.verify(tampered), false);

  const wrongIssuer = structuredClone(credential);
  wrongIssuer.issuerPublicKey = (await createIdentity()).publicKey;
  assert.equal(await PeerCredential.verify(wrongIssuer), false);
});

test("PeerCredential checks subject, app, scopes and expiry", async () => {
  const issuer = await createIdentity();
  const credential = await PeerCredential.issue({
    issuer,
    subjectId: "subject-id",
    appId: "noneos-blog",
    scopes: ["post:write"],
    expiresAt: Date.now() + 60_000,
  });

  assert.equal(await PeerCredential.verify(credential, { subjectId: "subject-id" }), true);
  assert.equal(await PeerCredential.verify(credential, { subjectId: "other" }), false);
  assert.equal(await PeerCredential.verify(credential, { appId: "noneos-blog" }), true);
  assert.equal(await PeerCredential.verify(credential, { appId: "noneos-chat" }), false);
  assert.equal(await PeerCredential.verify(credential, { scopes: ["post:write"] }), true);
  assert.equal(await PeerCredential.verify(credential, { scopes: ["post:delete"] }), false);
  assert.equal(
    await PeerCredential.verify(credential, { now: credential.expiresAt + 1 }),
    false,
  );
});
