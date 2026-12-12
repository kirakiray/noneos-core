import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_ACCOUNT, normalizeAccount, relayWorkerName } from "../../nos/peer/accounts.js";

test("account names default to \"default\"", () => {
  assert.equal(normalizeAccount(), DEFAULT_ACCOUNT);
  assert.equal(normalizeAccount(null), DEFAULT_ACCOUNT);
  assert.equal(normalizeAccount(""), DEFAULT_ACCOUNT);
  assert.equal(normalizeAccount("   "), DEFAULT_ACCOUNT);
  assert.equal(normalizeAccount("default"), DEFAULT_ACCOUNT);
});

test("account names are trimmed and preserved", () => {
  assert.equal(normalizeAccount(" work "), "work");
  assert.equal(normalizeAccount("demo-b"), "demo-b");
  assert.equal(normalizeAccount("林墨"), "林墨");
});

test("invalid account names are rejected", () => {
  assert.throws(() => normalizeAccount(42), /string/);
  assert.throws(() => normalizeAccount("a".repeat(65)), /64/);
  assert.throws(() => normalizeAccount("bad\u0000name"), /control/);
});

test("SharedWorker names are stable per account and relay", () => {
  const first = relayWorkerName("alice", "ws://localhost:8081");
  const second = relayWorkerName("alice", "ws://localhost:8081");
  assert.equal(first, second);
  assert.notEqual(first, relayWorkerName("bob", "ws://localhost:8081"));
  assert.notEqual(first, relayWorkerName("alice", "ws://localhost:8082"));
});
