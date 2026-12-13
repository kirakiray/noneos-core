import assert from "node:assert/strict";
import test from "node:test";
import { createIdentity } from "../../nos/peer/identity/identity.js";
import { PeerCredential } from "../../nos/peer/identity/credential.js";

test("PeerCredential issues a self-contained credential", async () => {
  const issuer = await createIdentity();
  const subject = await createIdentity();
  const credential = await PeerCredential.issue({
    issuer,
    subjectId: subject.userId,
    data: {
      appId: "noneos-blog",
      scopes: ["post:write", "badge:gold"],
      level: 3,
    },
  });

  assert.equal(credential.type, "PeerCredential");
  assert.equal(credential.issuerId, issuer.userId);
  assert.equal(credential.issuerPublicKey, issuer.publicKey);
  assert.equal(credential.subjectId, subject.userId);
  assert.deepEqual(credential.data.scopes, ["post:write", "badge:gold"]);
  assert.ok(credential.signature);
  assert.equal(await PeerCredential.verify(credential), true);
});

test("PeerCredential detects tampering", async () => {
  const issuer = await createIdentity();
  const credential = await PeerCredential.issue({
    issuer,
    subjectId: "subject-id",
    data: { appId: "noneos-blog", scopes: ["post:write"] },
  });

  const tampered = structuredClone(credential);
  tampered.data.scopes.push("admin");
  assert.equal(await PeerCredential.verify(tampered), false);

  const wrongIssuer = structuredClone(credential);
  wrongIssuer.issuerPublicKey = (await createIdentity()).publicKey;
  assert.equal(await PeerCredential.verify(wrongIssuer), false);
});

test("PeerCredential accepts arbitrary custom data", async () => {
  const issuer = await createIdentity();
  const data = {
    kind: "device-pairing",
    devicePublicKey: "device-key",
    permissions: ["file:transfer"],
    meta: { name: "我的平板", expiresAt: 123456 },
  };
  const credential = await PeerCredential.issue({ issuer, subjectId: "device", data });

  assert.deepEqual(credential.data, data);
  assert.equal(await PeerCredential.verify(credential), true);

  const changed = structuredClone(credential);
  changed.data.meta.name = "别人的平板";
  assert.equal(await PeerCredential.verify(changed), false);
});
