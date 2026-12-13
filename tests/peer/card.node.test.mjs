import test from "node:test";
import assert from "node:assert/strict";

import { PeerCard } from "../../nos/peer/identity/card.js";
import { createIdentity } from "../../nos/peer/identity/identity.js";

test("PeerCard defaults and serializes public fields", () => {
  const card = PeerCard.createDefault();
  assert.equal(card.name, "未命名用户");
  assert.deepEqual(card.toJSON(), {
    userId: "",
    publicKey: "",
    name: "未命名用户",
    bio: "",
    avatar: "",
    updatedAt: null,
    signature: null,
  });
});

test("PeerCard update merges fields and refreshes updatedAt", () => {
  const card = PeerCard.from({ name: "Alice", bio: "hello" });
  assert.equal(card.name, "Alice");
  card.update({ name: "Alice 2", avatar: "data:image/png;base64,AA==" });
  assert.equal(card.name, "Alice 2");
  assert.equal(card.bio, "hello");
  assert.equal(card.avatar, "data:image/png;base64,AA==");
  assert.ok(card.updatedAt);
});

test("PeerCard ignores unknown fields and clamps strings", () => {
  const card = PeerCard.from({
    name: "x".repeat(200),
    bio: "y".repeat(900),
    secret: "ignored",
  });
  assert.equal(card.name.length, 80);
  assert.equal(card.bio.length, 500);
  assert.equal("secret" in card.toJSON(), false);
});

test("PeerCard is signed by its identity and verifies with its own publicKey", async () => {
  const identity = await createIdentity();
  const card = PeerCard.from({ name: "Alice", bio: "hi" }).bindIdentity(identity);
  await card.sign(identity);

  assert.equal(await PeerCard.verify(card), true);
  assert.equal(await card.verify(), true);
  assert.equal(await PeerCard.verify(card.toJSON()), true);
  assert.equal(await card.resolveUserId(), identity.userId);
  assert.equal(await PeerCard.userId(card), identity.userId);
  assert.equal(await PeerCard.userId(card.publicKey), identity.userId);
  assert.equal(await PeerCard.userIdFromPublicKey(card.publicKey), identity.userId);

  const tampered = card.toJSON();
  tampered.name = "Mallory";
  assert.equal(await PeerCard.verify(tampered), false);

  const wrongUser = card.toJSON();
  wrongUser.userId = "0".repeat(64);
  assert.equal(await PeerCard.verify(wrongUser), false);
});

test("PeerCard.verify rejects malformed base64 without throwing", async () => {
  const identity = await createIdentity();
  const card = PeerCard.from({ name: "Bad" }).bindIdentity(identity);
  card.signature = "!!!";
  assert.equal(await PeerCard.verify(card), false);
  card.signature = "AAAA";
  card.publicKey = "AAAA";
  assert.equal(await PeerCard.verify(card), false);
});
