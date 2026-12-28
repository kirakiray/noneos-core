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
export const APP_FRAME_VERSION = 1;
export const APP_MAX_MESSAGE_BYTES = 16 * 1024;
export const APP_DEFAULT_CHANNEL = "default";
export const APP_MAX_APP_ID_BYTES = 256;
export const APP_MAX_CHANNEL_BYTES = 256;
export const APP_LIMITS = Object.freeze({
  maxMessageBytes: APP_MAX_MESSAGE_BYTES,
});

const HEADER_SIZE = 4 + 1 + 1 + 2 + 2 + 4;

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
  return { meta: JSON.parse(json), bytes: encoder.encode(json) };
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

/** 判断一段业务消息是否是 NAPP 应用帧（只看 magic）。 */
export const isAppFrame = (bytes) => {
  if (!bytes || bytes.byteLength < APP_FRAME_MAGIC.length) return false;
  for (let i = 0; i < APP_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== APP_FRAME_MAGIC[i]) return false;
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
