import { MAX_LIMIT, SNS_COLLECTIONS, SNS_SCHEMA_VERSION } from "./constants.js";
import { readLocalPage } from "./context.js";
import {
  followRecordId,
  normalizeUserId,
  uniqueErrors,
} from "./normalize.js";
import { decodeFollowRecord } from "./records.js";

/** 主动关注一个用户。关注本身是我签名的本地 Store 记录。 */
export const follow = async (ctx, userId) => {
  const targetId = normalizeUserId(userId);
  if (targetId === ctx.owner.id) {
    throw new Error("SNS users cannot follow themselves");
  }
  const follows = ctx.collection(SNS_COLLECTIONS.follows);
  const id = followRecordId(ctx.owner.id, targetId);
  const existing = await follows.getLocal(id);
  if (existing && !existing.deleted) {
    return existing;
  }
  return follows.put({
    v: SNS_SCHEMA_VERSION,
    targetId,
  }, { id });
};

export const unfollow = async (ctx, userId) => {
  const targetId = normalizeUserId(userId);
  const follows = ctx.collection(SNS_COLLECTIONS.follows);
  const id = followRecordId(ctx.owner.id, targetId);
  const existing = await follows.getLocal(id);
  if (!existing || existing.deleted) return false;
  await follows.delete(id);
  return true;
};

export const isFollowing = async (ctx, userId) => {
  const targetId = normalizeUserId(userId);
  if (targetId === ctx.owner.id) return false;
  const record = await ctx.collection(SNS_COLLECTIONS.follows)
    .getLocal(followRecordId(ctx.owner.id, targetId));
  return Boolean(
    record
    && !record.deleted
    && record.payload?.v === SNS_SCHEMA_VERSION
    && record.payload?.targetId === targetId,
  );
};

/** 返回我当前关注的 userId 列表，最新关注的排前面。 */
export const following = async (ctx) => {
  const page = await readLocalPage(ctx, SNS_COLLECTIONS.follows, { limit: MAX_LIMIT });
  return page.records
    .filter((record) =>
      !record.deleted
      && record.payload?.v === SNS_SCHEMA_VERSION
      && typeof record.payload?.targetId === "string")
    .map((record) => record.payload.targetId);
};

/**
 * 读取某个用户正在关注的人。返回目标用户 userId 的分页列表；
 * 自己调用时直接读本地，不发起网络请求。
 */
export const followingOf = async (
  ctx,
  userId,
  { limit = 20, cursor = null, timeout = 3000 } = {},
) => {
  const targetId = normalizeUserId(userId);
  if (targetId === ctx.owner.id) {
    const page = await readLocalPage(ctx, SNS_COLLECTIONS.follows, { limit, cursor });
    const records = [];
    for (const raw of page.records) {
      const followRecord = await decodeFollowRecord(ctx, raw, ctx.owner.id);
      if (followRecord) records.push(followRecord);
    }
    return { records, nextCursor: page.nextCursor, errors: [], partial: false };
  }

  const page = await ctx.store.queryPage({
    from: [targetId],
    authors: [targetId],
    collection: SNS_COLLECTIONS.follows,
    limit,
    cursor,
    timeout,
  });
  const records = [];
  for (const raw of page.records) {
    const followRecord = await decodeFollowRecord(ctx, raw, targetId);
    if (followRecord) records.push(followRecord);
  }
  return {
    records,
    nextCursor: page.nextCursor,
    errors: page.errors,
    partial: page.partial,
  };
};

export const countFollowingFromRecords = async (
  ctx,
  userId,
  { timeout = 3000 } = {},
) => {
  let count = 0;
  let cursor = null;
  const pages = [];
  do {
    const page = await followingOf(ctx, userId, {
      limit: MAX_LIMIT,
      cursor,
      timeout,
    });
    pages.push(page);
    count += page.records.length;
    cursor = page.nextCursor;
  } while (cursor);
  return {
    count,
    errors: uniqueErrors(pages),
    partial: pages.some((page) => page.partial),
  };
};
