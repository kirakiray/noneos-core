/**
 * 应用级实时消息信封（openApp）
 *
 * 二进制格式（大端）：
 *   0-3   magic "NAPP"
 *   4     version (u8) = 1
 *   5     flags (u8)   bit0 = reliable
 *   6-7   appIdLen (u16)
 *   8..   appId (utf8)
 *   ..    2B channelLen + channel (utf8)
 *   ..    4B metaLen + meta (utf8 JSON，可为空)
 *   ..    data (剩余字节)
 *
 * 限制：data + meta 的 UTF-8 字节合计不超过 16 KiB。
 * appId 是路由键（不是安全边界），channel 是应用内自定义分类。
 */
const encoder = new TextEncoder();

export const APP_FRAME_MAGIC = Object.freeze([0x4e, 0x41, 0x50, 0x50]); // "NAPP"
export const APP_TRANSFER_MAGIC = Object.freeze([0x4e, 0x41, 0x50, 0x4c]); // "NAPL"
export const APP_FRAME_VERSION = 1;
export const APP_TRANSFER_VERSION = 1;
export const APP_MAX_MESSAGE_BYTES = 16 * 1024;
export const APP_MAX_LARGE_MESSAGE_BYTES = 1024 * 1024;
export const APP_LARGE_CHUNK_BYTES = 64 * 1024;
export const APP_MAX_META_BYTES = APP_MAX_MESSAGE_BYTES;
export const APP_DEFAULT_CHANNEL = "default";
export const APP_MAX_APP_ID_BYTES = 256;
export const APP_MAX_CHANNEL_BYTES = 256;
export const APP_LIMITS = Object.freeze({
  maxMessageBytes: APP_MAX_MESSAGE_BYTES,
  maxLargeMessageBytes: APP_MAX_LARGE_MESSAGE_BYTES,
});

const HEADER_SIZE = 4 + 1 + 1 + 2 + 2 + 4;
const TRANSFER_HEADER_SIZE = 4 + 1 + 1 + 2 + 2 + 1 + 4 + 4 + 4 + 4;
const MAX_TRANSFER_ID_BYTES = 64;

export const APP_TRANSFER_KIND = Object.freeze({
  BEGIN: 1,
  CHUNK: 2,
  ACK: 3,
  ABORT: 4,
});

export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AppError";
    this.code = code;
  }
}

const isPlainObject = (value) => {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export const normalizeAppId = (appId) => {
  if (typeof appId !== "string" || !appId) {
    throw new AppError("invalid-app-id", "appId must be a non-empty string");
  }
  if (encoder.encode(appId).byteLength > APP_MAX_APP_ID_BYTES) {
    throw new AppError(
      "invalid-app-id",
      `appId must be at most ${APP_MAX_APP_ID_BYTES} UTF-8 bytes`,
    );
  }
  return appId;
};

export const normalizeChannel = (channel = APP_DEFAULT_CHANNEL) => {
  if (channel === undefined || channel === null) channel = APP_DEFAULT_CHANNEL;
  if (typeof channel !== "string" || !channel) {
    throw new AppError("invalid-channel", "channel must be a non-empty string");
  }
  if (encoder.encode(channel).byteLength > APP_MAX_CHANNEL_BYTES) {
    throw new AppError(
      "invalid-channel",
      `channel must be at most ${APP_MAX_CHANNEL_BYTES} UTF-8 bytes`,
    );
  }
  return channel;
};

export const normalizePayload = (payload) => {
  if (payload instanceof Uint8Array) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (typeof payload === "string") return encoder.encode(payload);
  if (isPlainObject(payload)) {
    let json;
    try {
      json = JSON.stringify(payload);
    } catch {
      throw new AppError("invalid-payload", "payload is not JSON-serializable");
    }
    if (typeof json !== "string") {
      throw new AppError("invalid-payload", "payload is not JSON-serializable");
    }
    return encoder.encode(json);
  }
  throw new AppError(
    "invalid-payload",
    "payload must be Uint8Array, ArrayBuffer, ArrayBufferView, string or a plain object",
  );
};

export const normalizeMeta = (meta) => {
  if (meta === undefined || meta === null) {
    return { meta: null, bytes: new Uint8Array(0) };
  }
  if (!isPlainObject(meta)) {
    throw new AppError("invalid-meta", "meta must be a plain JSON-serializable object");
  }
  let json;
  try {
    json = JSON.stringify(meta);
  } catch {
    throw new AppError("invalid-meta", "meta is not JSON-serializable");
  }
  if (typeof json !== "string") {
    throw new AppError("invalid-meta", "meta is not JSON-serializable");
  }
  const bytes = encoder.encode(json);
  if (bytes.byteLength > APP_MAX_META_BYTES) {
    throw new AppError(
      "invalid-meta",
      `meta must be at most ${APP_MAX_META_BYTES} UTF-8 bytes`,
    );
  }
  return { meta: JSON.parse(json), bytes };
};

/** 归一化 payload + meta 并检查 16 KiB 上限。 */
export const normalizeAppContent = ({ payload, meta = null } = {}) => {
  const data = normalizePayload(payload);
  const normalized = normalizeMeta(meta);
  const total = data.byteLength + normalized.bytes.byteLength;
  if (total > APP_MAX_MESSAGE_BYTES) {
    throw new AppError(
      "message-too-large",
      `app message is ${total} bytes (data + meta); limit is ${APP_MAX_MESSAGE_BYTES}`,
    );
  }
  return { data, meta: normalized.meta, metaBytes: normalized.bytes };
};

/** 归一化大消息 payload + meta，并检查 1 MiB 上限。 */
export const normalizeLargeAppContent = ({ payload, meta = null } = {}) => {
  const data = normalizePayload(payload);
  const normalized = normalizeMeta(meta);
  const total = data.byteLength + normalized.bytes.byteLength;
  if (total > APP_MAX_LARGE_MESSAGE_BYTES) {
    throw new AppError(
      "message-too-large",
      `large app message is ${total} bytes (data + meta); limit is ${APP_MAX_LARGE_MESSAGE_BYTES}`,
    );
  }
  return { data, meta: normalized.meta, metaBytes: normalized.bytes };
};

/** 判断一段业务消息是否是 NAPP 应用帧（只看 magic）。 */
export const isAppFrame = (bytes) => {
  if (!bytes || bytes.byteLength < APP_FRAME_MAGIC.length) return false;
  for (let i = 0; i < APP_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== APP_FRAME_MAGIC[i]) return false;
  }
  return true;
};

/** 判断一段业务消息是否是 NAPL 大消息帧（只看 magic）。 */
export const isAppTransferFrame = (bytes) => {
  if (!bytes || bytes.byteLength < APP_TRANSFER_MAGIC.length) return false;
  for (let i = 0; i < APP_TRANSFER_MAGIC.length; i++) {
    if (bytes[i] !== APP_TRANSFER_MAGIC[i]) return false;
  }
  return true;
};

export const encodeAppFrame = ({
  appId,
  channel = APP_DEFAULT_CHANNEL,
  payload,
  meta = null,
  reliable = true,
} = {}) => {
  const normalizedAppId = normalizeAppId(appId);
  const normalizedChannel = normalizeChannel(channel);
  const { data, metaBytes } = normalizeAppContent({ payload, meta });
  const appIdBytes = encoder.encode(normalizedAppId);
  const channelBytes = encoder.encode(normalizedChannel);
  if (appIdBytes.byteLength > APP_MAX_APP_ID_BYTES) {
    throw new AppError("invalid-app-id", "appId is too long");
  }
  if (channelBytes.byteLength > APP_MAX_CHANNEL_BYTES) {
    throw new AppError("invalid-channel", "channel is too long");
  }

  const total =
    HEADER_SIZE + appIdBytes.byteLength + channelBytes.byteLength
    + metaBytes.byteLength + data.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(APP_FRAME_MAGIC, 0);
  view.setUint8(4, APP_FRAME_VERSION);
  view.setUint8(5, reliable !== false ? 1 : 0);
  let offset = 6;
  view.setUint16(offset, appIdBytes.byteLength);
  offset += 2;
  out.set(appIdBytes, offset);
  offset += appIdBytes.byteLength;
  view.setUint16(offset, channelBytes.byteLength);
  offset += 2;
  out.set(channelBytes, offset);
  offset += channelBytes.byteLength;
  view.setUint32(offset, metaBytes.byteLength);
  offset += 4;
  out.set(metaBytes, offset);
  offset += metaBytes.byteLength;
  out.set(data, offset);
  return out;
};

export const decodeAppFrame = (input) => {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input?.buffer ?? input, input?.byteOffset ?? 0, input?.byteLength ?? 0);
  if (!isAppFrame(bytes)) {
    throw new AppError("invalid-app-frame", "not an app frame");
  }
  if (bytes.byteLength < HEADER_SIZE) {
    throw new AppError("invalid-app-frame", "app frame is too short");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(4) !== APP_FRAME_VERSION) {
    throw new AppError("invalid-app-frame", "unsupported app frame version");
  }
  const flags = view.getUint8(5);
  let offset = 6;
  const appIdLen = view.getUint16(offset);
  offset += 2;
  if (appIdLen === 0 || appIdLen > APP_MAX_APP_ID_BYTES || offset + appIdLen > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "invalid appId length");
  }
  const appId = new TextDecoder().decode(bytes.subarray(offset, offset + appIdLen));
  offset += appIdLen;
  if (offset + 2 > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "truncated channel length");
  }
  const channelLen = view.getUint16(offset);
  offset += 2;
  if (
    channelLen === 0
    || channelLen > APP_MAX_CHANNEL_BYTES
    || offset + channelLen > bytes.byteLength
  ) {
    throw new AppError("invalid-app-frame", "invalid channel length");
  }
  const channel = new TextDecoder().decode(bytes.subarray(offset, offset + channelLen));
  offset += channelLen;
  if (offset + 4 > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "truncated meta length");
  }
  const metaLen = view.getUint32(offset);
  offset += 4;
  if (offset + metaLen > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "invalid meta length");
  }
  let meta = null;
  if (metaLen > 0) {
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(offset, offset + metaLen)));
    } catch {
      throw new AppError("invalid-app-frame", "meta is not valid JSON");
    }
    if (!isPlainObject(parsed)) {
      throw new AppError("invalid-app-frame", "meta must be a JSON object");
    }
    meta = parsed;
  }
  offset += metaLen;
  const data = bytes.slice(offset);
  const total = data.byteLength + metaLen;
  if (total > APP_MAX_MESSAGE_BYTES) {
    throw new AppError(
      "message-too-large",
      `app message is ${total} bytes (data + meta); limit is ${APP_MAX_MESSAGE_BYTES}`,
    );
  }
  return {
    appId,
    channel,
    meta,
    data,
    reliable: (flags & 1) === 1,
  };
};

const readLengthPrefixed = (bytes, view, offset, lengthBytes, label) => {
  if (offset + lengthBytes > bytes.byteLength) {
    throw new AppError("invalid-app-frame", `truncated ${label} length`);
  }
  const length = lengthBytes === 1 ? view.getUint8(offset) : view.getUint16(offset);
  offset += lengthBytes;
  if (offset + length > bytes.byteLength) {
    throw new AppError("invalid-app-frame", `invalid ${label} length`);
  }
  return { value: bytes.subarray(offset, offset + length), offset: offset + length };
};

const chunkCountFor = (totalBytes) =>
  totalBytes === 0 ? 0 : Math.ceil(totalBytes / APP_LARGE_CHUNK_BYTES);

const expectedChunkBytes = (totalBytes, index) => {
  const offset = index * APP_LARGE_CHUNK_BYTES;
  return Math.min(APP_LARGE_CHUNK_BYTES, totalBytes - offset);
};

/**
 * 编码大消息控制/数据帧（NAPL）。
 *
 * 安全约束：begin 携带 meta，metaBytes + totalBytes ≤ 1 MiB；chunk 每片
 * ≤ 64 KiB；ACK/ABORT 不携带数据。
 */
export const encodeAppTransferFrame = ({
  kind,
  appId,
  channel = APP_DEFAULT_CHANNEL,
  transferId,
  totalBytes = 0,
  chunkCount = chunkCountFor(totalBytes),
  chunkIndex = 0,
  meta = null,
  data = new Uint8Array(0),
} = {}) => {
  const normalizedKind = Number(kind);
  if (!Object.values(APP_TRANSFER_KIND).includes(normalizedKind)) {
    throw new AppError("invalid-app-frame", "invalid transfer frame kind");
  }
  const normalizedAppId = normalizeAppId(appId);
  const normalizedChannel = normalizeChannel(channel);
  if (typeof transferId !== "string" || !transferId) {
    throw new AppError("invalid-app-frame", "transferId must be a non-empty string");
  }
  const transferIdBytes = encoder.encode(transferId);
  if (transferIdBytes.byteLength > MAX_TRANSFER_ID_BYTES) {
    throw new AppError("invalid-app-frame", "transferId is too long");
  }
  if (!Number.isInteger(totalBytes) || totalBytes < 0) {
    throw new AppError("invalid-app-frame", "invalid totalBytes");
  }
  if (!Number.isInteger(chunkCount) || chunkCount < 0 || chunkCount > 0xffffffff) {
    throw new AppError("invalid-app-frame", "invalid chunkCount");
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffffffff) {
    throw new AppError("invalid-app-frame", "invalid chunkIndex");
  }
  if (!(data instanceof Uint8Array)) {
    throw new AppError("invalid-payload", "transfer chunk data must be a Uint8Array");
  }
  const normalizedMeta = normalizeMeta(meta);
  if (normalizedKind !== APP_TRANSFER_KIND.BEGIN && normalizedMeta.bytes.byteLength > 0) {
    throw new AppError("invalid-app-frame", "only begin frames may carry meta");
  }
  if (normalizedKind === APP_TRANSFER_KIND.BEGIN) {
    if (data.byteLength > 0) {
      throw new AppError("invalid-app-frame", "begin frames must not carry data");
    }
    if (totalBytes + normalizedMeta.bytes.byteLength > APP_MAX_LARGE_MESSAGE_BYTES) {
      throw new AppError(
        "message-too-large",
        `large app message exceeds ${APP_MAX_LARGE_MESSAGE_BYTES} bytes`,
      );
    }
    if (chunkCount !== chunkCountFor(totalBytes)) {
      throw new AppError("invalid-app-frame", "chunkCount does not match totalBytes");
    }
  }
  if (normalizedKind === APP_TRANSFER_KIND.CHUNK) {
    if (data.byteLength === 0 || data.byteLength > APP_LARGE_CHUNK_BYTES) {
      throw new AppError("invalid-app-frame", "invalid chunk size");
    }
    if (chunkIndex >= chunkCount) {
      throw new AppError("invalid-app-frame", "chunkIndex out of range");
    }
    if (data.byteLength !== expectedChunkBytes(totalBytes, chunkIndex)) {
      throw new AppError("invalid-app-frame", "chunk size does not match totalBytes");
    }
  }
  if (
    normalizedKind === APP_TRANSFER_KIND.ACK
    || normalizedKind === APP_TRANSFER_KIND.ABORT
  ) {
    if (totalBytes !== 0 || chunkCount !== 0 || chunkIndex !== 0 || data.byteLength > 0) {
      throw new AppError("invalid-app-frame", "control frame must not carry data");
    }
  }

  const appIdBytes = encoder.encode(normalizedAppId);
  const channelBytes = encoder.encode(normalizedChannel);
  if (appIdBytes.byteLength > APP_MAX_APP_ID_BYTES) {
    throw new AppError("invalid-app-id", "appId is too long");
  }
  if (channelBytes.byteLength > APP_MAX_CHANNEL_BYTES) {
    throw new AppError("invalid-channel", "channel is too long");
  }
  const total =
    TRANSFER_HEADER_SIZE + appIdBytes.byteLength + channelBytes.byteLength
    + transferIdBytes.byteLength + normalizedMeta.bytes.byteLength + data.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(APP_TRANSFER_MAGIC, 0);
  view.setUint8(4, APP_TRANSFER_VERSION);
  view.setUint8(5, normalizedKind);
  let offset = 6;
  view.setUint16(offset, appIdBytes.byteLength);
  offset += 2;
  out.set(appIdBytes, offset);
  offset += appIdBytes.byteLength;
  view.setUint16(offset, channelBytes.byteLength);
  offset += 2;
  out.set(channelBytes, offset);
  offset += channelBytes.byteLength;
  view.setUint8(offset, transferIdBytes.byteLength);
  offset += 1;
  out.set(transferIdBytes, offset);
  offset += transferIdBytes.byteLength;
  view.setUint32(offset, totalBytes);
  offset += 4;
  view.setUint32(offset, chunkCount);
  offset += 4;
  view.setUint32(offset, chunkIndex);
  offset += 4;
  view.setUint32(offset, normalizedMeta.bytes.byteLength);
  offset += 4;
  out.set(normalizedMeta.bytes, offset);
  offset += normalizedMeta.bytes.byteLength;
  out.set(data, offset);
  return out;
};

export const decodeAppTransferFrame = (input) => {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input?.buffer ?? input, input?.byteOffset ?? 0, input?.byteLength ?? 0);
  if (!isAppTransferFrame(bytes)) {
    throw new AppError("invalid-app-frame", "not an app transfer frame");
  }
  if (bytes.byteLength < TRANSFER_HEADER_SIZE) {
    throw new AppError("invalid-app-frame", "app transfer frame is too short");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(4) !== APP_TRANSFER_VERSION) {
    throw new AppError("invalid-app-frame", "unsupported app transfer frame version");
  }
  const kind = view.getUint8(5);
  if (!Object.values(APP_TRANSFER_KIND).includes(kind)) {
    throw new AppError("invalid-app-frame", "invalid app transfer kind");
  }
  let offset = 6;
  if (offset + 2 > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "truncated appId length");
  }
  const appIdLen = view.getUint16(offset);
  offset += 2;
  if (appIdLen === 0 || appIdLen > APP_MAX_APP_ID_BYTES || offset + appIdLen > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "invalid appId length");
  }
  const appId = new TextDecoder().decode(bytes.subarray(offset, offset + appIdLen));
  offset += appIdLen;
  if (offset + 2 > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "truncated channel length");
  }
  const channelLen = view.getUint16(offset);
  offset += 2;
  if (
    channelLen === 0
    || channelLen > APP_MAX_CHANNEL_BYTES
    || offset + channelLen > bytes.byteLength
  ) {
    throw new AppError("invalid-app-frame", "invalid channel length");
  }
  const channel = new TextDecoder().decode(bytes.subarray(offset, offset + channelLen));
  offset += channelLen;
  const transferIdPart = readLengthPrefixed(bytes, view, offset, 1, "transferId");
  if (transferIdPart.value.byteLength === 0) {
    throw new AppError("invalid-app-frame", "empty transferId");
  }
  const transferId = new TextDecoder().decode(transferIdPart.value);
  offset = transferIdPart.offset;
  if (offset + 16 > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "truncated transfer header");
  }
  const totalBytes = view.getUint32(offset);
  offset += 4;
  const chunkCount = view.getUint32(offset);
  offset += 4;
  const chunkIndex = view.getUint32(offset);
  offset += 4;
  const metaLen = view.getUint32(offset);
  offset += 4;
  if (offset + metaLen > bytes.byteLength) {
    throw new AppError("invalid-app-frame", "invalid meta length");
  }
  if (metaLen > APP_MAX_META_BYTES) {
    throw new AppError("invalid-meta", "meta is too large");
  }
  let meta = null;
  if (metaLen > 0) {
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(offset, offset + metaLen)));
    } catch {
      throw new AppError("invalid-app-frame", "meta is not valid JSON");
    }
    if (!isPlainObject(parsed)) {
      throw new AppError("invalid-app-frame", "meta must be a JSON object");
    }
    meta = parsed;
  }
  offset += metaLen;
  const data = bytes.slice(offset);
  if (totalBytes + metaLen > APP_MAX_LARGE_MESSAGE_BYTES) {
    throw new AppError("message-too-large", "large app message exceeds limit");
  }
  const expectedChunks = chunkCountFor(totalBytes);
  if (chunkCount !== expectedChunks) {
    throw new AppError("invalid-app-frame", "chunkCount does not match totalBytes");
  }
  if (kind === APP_TRANSFER_KIND.BEGIN) {
    if (data.byteLength !== 0 || chunkIndex !== 0) {
      throw new AppError("invalid-app-frame", "invalid begin frame");
    }
  } else if (kind === APP_TRANSFER_KIND.CHUNK) {
    if (metaLen !== 0) {
      throw new AppError("invalid-app-frame", "only begin frames may carry meta");
    }
    if (chunkIndex >= chunkCount) {
      throw new AppError("invalid-app-frame", "chunkIndex out of range");
    }
    if (data.byteLength !== expectedChunkBytes(totalBytes, chunkIndex)) {
      throw new AppError("invalid-app-frame", "chunk size does not match totalBytes");
    }
  } else if (totalBytes !== 0 || chunkCount !== 0 || chunkIndex !== 0 || metaLen !== 0 || data.byteLength !== 0) {
    throw new AppError("invalid-app-frame", "invalid control frame");
  }
  return {
    kind,
    appId,
    channel,
    transferId,
    totalBytes,
    chunkCount,
    chunkIndex,
    meta,
    data,
  };
};
