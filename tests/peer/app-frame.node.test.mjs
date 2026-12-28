import test from "node:test";
import assert from "node:assert/strict";

import {
  APP_DEFAULT_CHANNEL,
  APP_LARGE_CHUNK_BYTES,
  APP_LIMITS,
  APP_TRANSFER_KIND,
  decodeAppFrame,
  decodeAppTransferFrame,
  encodeAppFrame,
  encodeAppTransferFrame,
  isAppFrame,
  isAppTransferFrame,
} from "../../nos/peer/app/app-frame.js";

test("app frame round-trips binary payload, meta, channel and reliable flag", () => {
  const payload = new Uint8Array([1, 2, 3, 255]);
  const frame = encodeAppFrame({
    appId: "game",
    channel: "state",
    payload,
    meta: { region: "north", tick: 3 },
    reliable: false,
  });
  assert.equal(isAppFrame(frame), true);
  const decoded = decodeAppFrame(frame);
  assert.equal(decoded.appId, "game");
  assert.equal(decoded.channel, "state");
  assert.deepEqual([...decoded.data], [1, 2, 3, 255]);
  assert.deepEqual(decoded.meta, { region: "north", tick: 3 });
  assert.equal(decoded.reliable, false);
});

test("app frame supports string/object payload and defaults", () => {
  const stringFrame = encodeAppFrame({
    appId: "game",
    payload: "hello",
  });
  const stringDecoded = decodeAppFrame(stringFrame);
  assert.equal(stringDecoded.channel, APP_DEFAULT_CHANNEL);
  assert.equal(stringDecoded.meta, null);
  assert.equal(stringDecoded.reliable, true);
  assert.equal(new TextDecoder().decode(stringDecoded.data), "hello");

  const objectDecoded = decodeAppFrame(encodeAppFrame({
    appId: "game",
    payload: { hello: "world" },
    meta: { index: 2 },
  }));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(objectDecoded.data)), {
    hello: "world",
  });
  assert.deepEqual(objectDecoded.meta, { index: 2 });
});

test("app message limit is 16 KiB over data + meta", () => {
  assert.equal(APP_LIMITS.maxMessageBytes, 16 * 1024);
  // 恰好 16 KiB 的 data 不包含 meta，应当允许。
  const exact = new Uint8Array(APP_LIMITS.maxMessageBytes);
  const frame = encodeAppFrame({ appId: "game", payload: exact });
  assert.equal(decodeAppFrame(frame).data.byteLength, APP_LIMITS.maxMessageBytes);

  assert.throws(
    () => encodeAppFrame({
      appId: "game",
      payload: new Uint8Array(APP_LIMITS.maxMessageBytes + 1),
    }),
    (err) => err.code === "message-too-large",
  );
  assert.throws(
    () => encodeAppFrame({
      appId: "game",
      payload: new Uint8Array(APP_LIMITS.maxMessageBytes - 2),
      meta: { a: 1 },
    }),
    (err) => err.code === "message-too-large",
  );
});

test("app frame rejects invalid content and malformed frames", () => {
  assert.throws(
    () => encodeAppFrame({ appId: "game", payload: 123 }),
    (err) => err.code === "invalid-payload",
  );
  assert.throws(
    () => encodeAppFrame({ appId: "game", payload: "x", meta: [1, 2] }),
    (err) => err.code === "invalid-meta",
  );
  assert.throws(
    () => encodeAppFrame({ appId: "game", payload: "x", channel: "" }),
    (err) => err.code === "invalid-channel",
  );
  assert.throws(
    () => encodeAppFrame({ appId: "", payload: "x" }),
    (err) => err.code === "invalid-app-id",
  );
  assert.equal(isAppFrame(new TextEncoder().encode('{"__noneosStore":1}')), false);
  assert.throws(
    () => decodeAppFrame(new Uint8Array([0x4e, 0x41, 0x50, 0x50])),
    (err) => err.code === "invalid-app-frame",
  );
  const frame = encodeAppFrame({ appId: "game", payload: "hello" });
  const badVersion = frame.slice();
  badVersion[4] = 99;
  assert.throws(
    () => decodeAppFrame(badVersion),
    (err) => err.code === "invalid-app-frame",
  );
  assert.throws(
    () => decodeAppFrame(frame.slice(0, 12)),
    (err) => err.code === "invalid-app-frame"
      || err.code === "invalid-meta"
      || err.code === "message-too-large",
  );
});

test("large app transfer frames round-trip begin/chunk/ack/abort", () => {
  assert.equal(APP_LIMITS.maxLargeMessageBytes, 1024 * 1024);
  assert.equal(APP_LARGE_CHUNK_BYTES, 64 * 1024);
  const totalBytes = APP_LARGE_CHUNK_BYTES + 5;
  const chunkCount = Math.ceil(totalBytes / APP_LARGE_CHUNK_BYTES);
  const begin = encodeAppTransferFrame({
    kind: APP_TRANSFER_KIND.BEGIN,
    appId: "game",
    channel: "map",
    transferId: "transfer-1",
    totalBytes,
    chunkCount,
    meta: { name: "map.bin" },
  });
  assert.equal(isAppTransferFrame(begin), true);
  assert.equal(isAppFrame(begin), false);
  const beginDecoded = decodeAppTransferFrame(begin);
  assert.equal(beginDecoded.kind, APP_TRANSFER_KIND.BEGIN);
  assert.equal(beginDecoded.appId, "game");
  assert.equal(beginDecoded.channel, "map");
  assert.equal(beginDecoded.transferId, "transfer-1");
  assert.equal(beginDecoded.totalBytes, totalBytes);
  assert.equal(beginDecoded.chunkCount, chunkCount);
  assert.deepEqual(beginDecoded.meta, { name: "map.bin" });
  assert.equal(beginDecoded.data.byteLength, 0);

  const chunkData = new Uint8Array(APP_LARGE_CHUNK_BYTES).fill(7);
  const chunk = encodeAppTransferFrame({
    kind: APP_TRANSFER_KIND.CHUNK,
    appId: "game",
    channel: "map",
    transferId: "transfer-1",
    totalBytes,
    chunkCount,
    chunkIndex: 0,
    data: chunkData,
  });
  const chunkDecoded = decodeAppTransferFrame(chunk);
  assert.equal(chunkDecoded.kind, APP_TRANSFER_KIND.CHUNK);
  assert.equal(chunkDecoded.chunkIndex, 0);
  assert.equal(chunkDecoded.data.byteLength, APP_LARGE_CHUNK_BYTES);
  assert.equal(chunkDecoded.data[0], 7);

  for (const kind of [APP_TRANSFER_KIND.ACK, APP_TRANSFER_KIND.ABORT]) {
    const control = encodeAppTransferFrame({
      kind,
      appId: "game",
      channel: "map",
      transferId: "transfer-1",
    });
    const decoded = decodeAppTransferFrame(control);
    assert.equal(decoded.kind, kind);
    assert.equal(decoded.transferId, "transfer-1");
    assert.equal(decoded.data.byteLength, 0);
  }
});

test("large app transfer enforces 1 MiB total, chunk size and structure", () => {
  assert.doesNotThrow(() => encodeAppTransferFrame({
    kind: APP_TRANSFER_KIND.BEGIN,
    appId: "game",
    transferId: "max",
    totalBytes: 1024 * 1024,
    chunkCount: 16,
  }));
  assert.throws(
    () => encodeAppTransferFrame({
      kind: APP_TRANSFER_KIND.BEGIN,
      appId: "game",
      transferId: "too-large",
      totalBytes: 1024 * 1024,
      chunkCount: 16,
      meta: { a: 1 },
    }),
    (err) => err.code === "message-too-large",
  );
  assert.throws(
    () => encodeAppTransferFrame({
      kind: APP_TRANSFER_KIND.CHUNK,
      appId: "game",
      transferId: "bad-chunk",
      totalBytes: 100,
      chunkCount: 1,
      chunkIndex: 0,
      data: new Uint8Array(50),
    }),
    (err) => err.code === "invalid-app-frame",
  );
  assert.throws(
    () => encodeAppTransferFrame({
      kind: APP_TRANSFER_KIND.CHUNK,
      appId: "game",
      transferId: "bad-meta",
      totalBytes: 100,
      chunkCount: 1,
      chunkIndex: 0,
      meta: { a: 1 },
      data: new Uint8Array(100),
    }),
    (err) => err.code === "invalid-app-frame",
  );
  const bad = encodeAppTransferFrame({
    kind: APP_TRANSFER_KIND.ACK,
    appId: "game",
    transferId: "bad",
  });
  bad[4] = 99;
  assert.throws(
    () => decodeAppTransferFrame(bad),
    (err) => err.code === "invalid-app-frame",
  );
});
