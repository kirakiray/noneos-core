import test from "node:test";
import assert from "node:assert/strict";

import { PeerCard } from "../../nos/peer/card.js";

test("PeerCard defaults and serializes public fields", () => {
  const card = PeerCard.createDefault();
  assert.equal(card.name, "未命名用户");
  assert.deepEqual(card.toJSON(), {
    name: "未命名用户",
    bio: "",
    avatar: "",
    updatedAt: null,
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
