import test from "node:test";
import assert from "node:assert/strict";

import { isShareFresh, mergeSharedRecords } from "../../nos/peer/store-share.js";

const record = (authorId, id, updatedAt, extra = {}) => ({
  authorId,
  id,
  updatedAt,
  ...extra,
});

test("mergeSharedRecords sorts and dedupes local and shared records", () => {
  const merged = mergeSharedRecords({
    local: [record("b", "1", "2026-01-01T00:00:00.000Z")],
    shared: [
      record("a", "2", "2026-01-02T00:00:00.000Z"),
      record("a", "1", "2026-01-02T00:00:00.000Z"),
      record("b", "1", "2026-01-01T00:00:00.000Z"),
    ],
    limit: 10,
  });

  assert.deepEqual(
    merged.map((item) => `${item.authorId}:${item.id}`),
    ["a:2", "a:1", "b:1"],
  );
});

test("mergeSharedRecords applies match filter and limit", () => {
  const merged = mergeSharedRecords({
    local: [record("b", "1", "2026-01-01T00:00:00.000Z")],
    shared: [
      record("a", "2", "2026-01-02T00:00:00.000Z"),
      record("a", "3", "2026-01-03T00:00:00.000Z"),
    ],
    limit: 2,
    matches: (item) => item.authorId === "a",
  });

  assert.deepEqual(merged.map((item) => item.id), ["3", "2"]);
});

test("isShareFresh respects ttl", () => {
  const now = Date.parse("2026-01-01T02:00:00.000Z");
  assert.equal(
    isShareFresh(record("a", "1", "", { cachedAt: "2026-01-01T01:30:00.000Z" }), 3600000, now),
    true,
  );
  assert.equal(
    isShareFresh(record("a", "1", "", { cachedAt: "2026-01-01T00:00:00.000Z" }), 3600000, now),
    false,
  );
  assert.equal(isShareFresh(record("a", "1", ""), 0, now), true);
});
