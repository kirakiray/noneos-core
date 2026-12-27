import { SNS_COLLECTIONS, SNS_SCHEMA_VERSION } from "./constants.js";
import { readLocalPage } from "./context.js";
import { normalizeDraft, normalizeUserId, readPostPayload } from "./normalize.js";
import { decodePost } from "./records.js";

/** 发布一篇署名博客。返回已签名内容的 SnsPost 视图。 */
export const publishPost = async (ctx, input) => {
  const draft = normalizeDraft(input);
  const record = await ctx.collection(SNS_COLLECTIONS.posts).put({
    v: SNS_SCHEMA_VERSION,
    ...draft,
  }, { id: crypto.randomUUID() });
  return decodePost(ctx, record, null);
};

/** 修改自己的一篇博客；未传入的字段保持不变。 */
export const editPost = async (ctx, postId, patch) => {
  const id = normalizeUserId(postId);
  const posts = ctx.collection(SNS_COLLECTIONS.posts);
  const existing = await posts.getLocal(id);
  const base = existing && !existing.deleted
    ? readPostPayload(existing.payload)
    : null;
  if (!base) throw new Error(`SNS post not found: ${id}`);
  const draft = normalizeDraft(patch, base, { partial: true });
  const record = await posts.put({
    v: SNS_SCHEMA_VERSION,
    ...draft,
  }, { id });
  return decodePost(ctx, record, null);
};

/** 删除自己的博客，写入标准 Store tombstone。 */
export const deletePost = async (ctx, postId) => {
  const id = normalizeUserId(postId);
  const posts = ctx.collection(SNS_COLLECTIONS.posts);
  const existing = await posts.getLocal(id);
  if (!existing || existing.deleted) return false;
  await posts.delete(id);
  return true;
};

/** 读取自己的博客，按更新时间从新到旧分页。 */
export const myPosts = async (ctx, { limit = 20, cursor = null } = {}) => {
  const page = await readLocalPage(ctx, SNS_COLLECTIONS.posts, { limit, cursor });
  const records = [];
  for (const raw of page.records) {
    const post = await decodePost(ctx, raw, null);
    if (post) records.push(post);
  }
  return { records, nextCursor: page.nextCursor };
};
