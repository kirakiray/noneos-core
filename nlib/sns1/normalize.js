import {
  MAX_CONTENT_LENGTH,
  MAX_LIMIT,
  MAX_TITLE_LENGTH,
  SNS_SCHEMA_VERSION,
} from "./constants.js";

export const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const normalizeUserId = (userId) => {
  if (typeof userId !== "string" || !userId.trim()) {
    throw new TypeError("SNS userId must be a non-empty string");
  }
  return userId.trim();
};

export const normalizeLimit = (limit, fallback = 20) => {
  if (!Number.isInteger(limit)) return fallback;
  return Math.min(Math.max(limit, 1), MAX_LIMIT);
};

export const readFollowingCount = (payload) => {
  const count = payload?.stats?.followingCount;
  return Number.isInteger(count) && count >= 0 ? count : null;
};

export const cursorOfRecord = (record) => ({
  updatedAt: record.updatedAt,
  id: record.id,
  ...(record.authorId ? { authorId: record.authorId } : {}),
});

export const uniqueErrors = (pages) => {
  const seen = new Set();
  const errors = [];
  for (const page of pages) {
    for (const error of page?.errors || []) {
      const key = `${error?.peerId ?? ""}|${error?.code ?? ""}|${error?.message ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errors.push(error);
    }
  }
  return errors;
};

export const normalizeDraft = (input, base = null, { partial = false } = {}) => {
  if (!isObject(input)) {
    throw new TypeError("SNS post must be an object");
  }

  let title = base?.title ?? "";
  let content = base?.content ?? "";
  let changed = false;

  if (!partial || Object.hasOwn(input, "title")) {
    if (typeof input.title !== "string") {
      throw new TypeError("SNS post title must be a string");
    }
    title = input.title.trim();
    if (!title) throw new Error("SNS post title is required");
    if (title.length > MAX_TITLE_LENGTH) {
      throw new RangeError(`SNS post title must be at most ${MAX_TITLE_LENGTH} characters`);
    }
    changed = true;
  }

  if (!partial || Object.hasOwn(input, "content")) {
    if (typeof input.content !== "string") {
      throw new TypeError("SNS post content must be a string");
    }
    content = input.content;
    if (!content.trim()) throw new Error("SNS post content is required");
    if (content.length > MAX_CONTENT_LENGTH) {
      throw new RangeError(`SNS post content must be at most ${MAX_CONTENT_LENGTH} characters`);
    }
    changed = true;
  }

  if (!changed) {
    throw new TypeError("SNS post edit requires title or content");
  }
  return { title, content };
};

export const readPostPayload = (payload) => {
  if (
    !isObject(payload)
    || payload.v !== SNS_SCHEMA_VERSION
    || typeof payload.title !== "string"
    || typeof payload.content !== "string"
    || !payload.title.trim()
    || !payload.content.trim()
    || payload.title.length > MAX_TITLE_LENGTH
    || payload.content.length > MAX_CONTENT_LENGTH
  ) {
    return null;
  }
  return { title: payload.title, content: payload.content };
};

export const followRecordId = (ownerId, targetId) =>
  `follow:${ownerId}:${targetId}`;

export const likeRecordId = (ownerId, authorId, postId) =>
  `like:${ownerId}:${authorId}:${encodeURIComponent(postId)}`;

export const originalPostRecord = (post) => post?.record ?? post;
