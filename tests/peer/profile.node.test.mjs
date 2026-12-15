import test from "node:test";
import assert from "node:assert/strict";

import { PeerIdentity, PeerCard, PeerProfile, createIdentity } from "../../nos/peer/index.js";
import { MemoryStorage } from "./helpers/memory-storage.js";

const makeIdentity = async (account = "work") =>
  new PeerIdentity(await createIdentity(), account);

test("PeerIdentity is signing-only and no longer owns a card", async () => {
  const identity = await makeIdentity();
  assert.equal(identity.userId.length, 64);
  assert.equal(identity.card, undefined);
  assert.equal("card" in identity, false);
  assert.equal("updateCard" in identity, false);
  assert.equal(await PeerCard.verify(PeerCard.createDefault("work", identity.userId)), false);
});

test("PeerProfile owns, signs and persists the card", async () => {
  const identity = await makeIdentity();
  const storage = new MemoryStorage();
  const profile = PeerProfile.fromIdentity(identity, { storage });

  assert.equal(profile.card.userId, identity.userId);
  await profile.ensureValid();
  assert.equal(await PeerCard.verify(profile.card), true);

  await profile.update({ name: "林墨", bio: "profile owner" });
  assert.equal(profile.card.name, "林墨");
  assert.equal(profile.card.bio, "profile owner");
  assert.equal(await PeerCard.verify(profile.card), true);

  const saved = await storage.getItem("profile:work");
  assert.equal(saved.name, "林墨");
  assert.equal(saved.userId, identity.userId);
});

test("PeerProfile migrates the legacy card stored inside identity data", async () => {
  const identity = await makeIdentity();
  const legacy = new MemoryStorage();
  const legacyCard = PeerCard.from({ name: "旧卡片", bio: "legacy" }).bindIdentity(identity);
  await legacyCard.sign(identity);
  await legacy.setItem("identity:work", {
    userId: identity.userId,
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
    card: legacyCard.toJSON(),
  });

  const storage = new MemoryStorage();
  const profile = await PeerProfile.load(identity, {
    account: "work",
    storage,
    legacyStorage: legacy,
  });

  assert.equal(profile.card.name, "旧卡片");
  assert.equal(profile.card.bio, "legacy");
  assert.equal(await PeerCard.verify(profile.card), true);
  assert.equal((await storage.getItem("profile:work")).name, "旧卡片");
});
