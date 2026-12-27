import { SNS_COLLECTIONS, SNS_SCHEMA_VERSION } from "./constants.js";
import { readLocalPage } from "./context.js";
import {
  likeRecordId,
  normalizeUserId,
  originalPostRecord,
} from "./normalize.js";
import { decodeLikeRecord, decodePost } from "./records.js";

export const localLikesPage = async (
  ctx,
  { limit = 20, cursor = null } = {},
) => {
  const page = await readLocalPage(ctx, SNS_COLLECTIONS.likes, { limit, cursor });
  const records = [];
  for (const raw of page.records) {
    const post = await decodeLikeRecord(ctx, raw, ctx.owner.id);
    if (post) records.push(post);
  }
  return { records, nextCursor: page.nextCursor };
};

/** 读取某个用户主动点赞的帖子。 */
export const likedBy = async (
  ctx,
  userId,
  { limit = 20, cursor = null, timeout = 3000 } = {},
) => {
  const targetId = normalizeUserId(userId);
  if (targetId === ctx.owner.id) {
    return {
      ...(await localLikesPage(ctx, { limit, cursor })),
      errors: [],
      partial: false,
    };
  }

  const page = await ctx.store.queryPage({
    from: [targetId],
    authors: [targetId],
    collection: SNS_COLLECTIONS.likes,
    limit,
    cursor,
    timeout,
  });
  const records = [];
  for (const raw of page.records) {
    const post = await decodeLikeRecord(ctx, raw, targetId);
    if (post) records.push(post);
  }
  return {
    records,
    nextCursor: page.nextCursor,
    errors: page.errors,
    partial: page.partial,
  };
};

/**
 * 主动点赞一篇博客，保存带原作者签名的帖子快照到自己的 likes 集合。
 * 这是用户主动行为，与是否关注原作者无关；重复点赞是幂等的。
 */
export const like = async (ctx, post) => {
  const record = originalPostRecord(post);
  const normalized = await decodePost(ctx, record, null);
  if (!normalized) throw new TypeError("like requires a valid SNS post");

  const likes = ctx.collection(SNS_COLLECTIONS.likes);
  const id = likeRecordId(ctx.owner.id, normalized.authorId, normalized.id);
  const existing = await likes.getLocal(id);
  const sameSnapshot = existing
    && !existing.deleted
    && existing.payload?.v === SNS_SCHEMA_VERSION
    && existing.payload?.snapshot?.signature === record.signature
    && existing.payload?.snapshot?.authorId === record.authorId;
  if (!sameSnapshot) {
    await likes.put({
      v: SNS_SCHEMA_VERSION,
      snapshot: record,
    }, { id });
  }
  return { post: normalized, liked: true };
};

/** 检查自己是否点赞过这篇博客。 */
export const isLiked = async (ctx, post) => {
  const record = originalPostRecord(post);
  if (!record?.authorId || !record?.id) return false;
  const id = likeRecordId(ctx.owner.id, record.authorId, record.id);
  const existing = await ctx.collection(SNS_COLLECTIONS.likes).getLocal(id);
  return Boolean(existing && !existing.deleted && existing.payload?.v === SNS_SCHEMA_VERSION);
};

/** 取消自己的点赞；已经传给别人的快照无法撤回。 */
export const unlike = async (ctx, post) => {
  const record = originalPostRecord(post);
  if (!record?.authorId || !record?.id) return false;
  const id = likeRecordId(ctx.owner.id, record.authorId, record.id);
  const likes = ctx.collection(SNS_COLLECTIONS.likes);
  const existing = await likes.getLocal(id);
  if (!existing || existing.deleted) return false;
  await likes.delete(id);
  return true;
};
