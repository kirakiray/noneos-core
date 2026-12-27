import {
  PeerCard,
  compareFreshness,
  compareRecords,
} from "../../nos/peer/index.js";
import { SNS_COLLECTIONS } from "./constants.js";
import {
  normalizeLimit,
  normalizeUserId,
  readFollowingCount,
  uniqueErrors,
} from "./normalize.js";
import {
  decodeLikeRecord,
  decodePost,
  decodeProfileRecord,
} from "./records.js";
import {
  countFollowingFromRecords,
  following,
  isFollowing,
} from "./follows.js";
import { myPosts } from "./posts.js";
import { localLikesPage } from "./likes.js";

/**
 * 获取某个人的个人页面数据：
 * profile = 个人资料；followingCount = 关注数量；
 * posts = 自己写的博客；likes = 主动点赞过的帖子。
 * 自己调用时直接读本地，不发起网络请求。
 */
export const user = async (
  ctx,
  userId,
  { limit = 20, cursor = null, timeout = 3000 } = {},
) => {
  const targetId = normalizeUserId(userId);
  if (targetId === ctx.owner.id) {
    const ownProfile = await ctx.collection(SNS_COLLECTIONS.profiles)
      .getLocal(ctx.owner.id);
    let followingCount = readFollowingCount(ownProfile?.payload);
    if (followingCount === null) {
      followingCount = (await countFollowingFromRecords(ctx, ctx.owner.id)).count;
    }
    return {
      profile: ctx.owner.card,
      isFollowing: false,
      followingCount,
      posts: await myPosts(ctx, { limit, cursor }),
      likes: await localLikesPage(ctx, { limit, cursor }),
      errors: [],
      partial: false,
    };
  }

  const [profilePage, postsPage, likesPage] = await Promise.all([
    ctx.store.queryPage({
      from: [targetId],
      authors: [targetId],
      collection: SNS_COLLECTIONS.profiles,
      limit: 1,
      timeout,
    }),
    ctx.store.queryPage({
      from: [targetId],
      authors: [targetId],
      collection: SNS_COLLECTIONS.posts,
      limit,
      cursor,
      timeout,
    }),
    ctx.store.queryPage({
      from: [targetId],
      authors: [targetId],
      collection: SNS_COLLECTIONS.likes,
      limit,
      cursor,
      timeout,
    }),
  ]);

  let profile = null;
  let followingCount = null;
  for (const record of profilePage.records) {
    profile = await decodeProfileRecord(ctx, record, targetId);
    if (profile) {
      followingCount = readFollowingCount(record.payload);
      break;
    }
  }
  if (!profile) {
    const peerCard = ctx.owner.peer?.(targetId)?.card;
    if (
      peerCard
      && peerCard.userId === targetId
      && await PeerCard.verify(peerCard)
    ) {
      profile = peerCard;
    }
  }
  let followingFallback = null;
  if (followingCount === null) {
    followingFallback = await countFollowingFromRecords(ctx, targetId, { timeout });
    followingCount = followingFallback.count;
  }

  const posts = [];
  for (const record of postsPage.records) {
    const post = await decodePost(ctx, record, null);
    if (post) posts.push(post);
  }
  const likes = [];
  for (const record of likesPage.records) {
    const post = await decodeLikeRecord(ctx, record, targetId);
    if (post) likes.push(post);
  }

  const errors = uniqueErrors([profilePage, postsPage, likesPage, followingFallback]);
  return {
    profile,
    isFollowing: await isFollowing(ctx, targetId),
    followingCount,
    posts: { records: posts, nextCursor: postsPage.nextCursor },
    likes: { records: likes, nextCursor: likesPage.nextCursor },
    errors,
    partial: errors.length > 0,
  };
};

export const collectPosts = async (
  ctx,
  providerIds,
  { limit = 20, timeout = 3000 } = {},
) => {
  const pageSize = normalizeLimit(limit);
  const fetchLimit = normalizeLimit(Math.max(pageSize * 3, 20));
  const providers = [...new Set(providerIds)].filter((id) =>
    typeof id === "string" && id && id !== ctx.owner.id);

  if (providers.length === 0) {
    return { posts: [], errors: [], partial: false };
  }

  const [postsPage, likesPage] = await Promise.all([
    ctx.store.queryPage({
      from: providers,
      authors: providers,
      collection: SNS_COLLECTIONS.posts,
      limit: fetchLimit,
      timeout,
    }),
    ctx.store.queryPage({
      from: providers,
      authors: providers,
      collection: SNS_COLLECTIONS.likes,
      limit: fetchLimit,
      timeout,
    }),
  ]);

  const best = new Map();
  const consider = (post) => {
    if (!post) return;
    const key = `${post.authorId}:${post.id}`;
    const existing = best.get(key);
    if (!existing) {
      best.set(key, post);
      return;
    }
    const freshness = compareFreshness(post.record, existing.record);
    if (freshness > 0 || (freshness === 0 && !post.likedBy && existing.likedBy)) {
      best.set(key, post);
    }
  };

  for (const record of postsPage.records) {
    consider(await decodePost(ctx, record, null));
  }
  for (const record of likesPage.records) {
    consider(await decodeLikeRecord(ctx, record, record.authorId));
  }

  const errors = uniqueErrors([postsPage, likesPage]);
  return {
    posts: [...best.values()]
      .sort((a, b) => compareRecords(a.record, b.record))
      .slice(0, pageSize),
    errors,
    partial: errors.length > 0,
  };
};

/**
 * 广场：合并本机内容 + 当前可发现的在线 SNS 服务提供者的 posts 与 likes。
 * 当前版本没有全局索引，只返回本次发现并查询到的结果，不做跨请求分页。
 */
export const square = async (
  ctx,
  { limit = 20, timeout = 3000, discoverLimit = 20 } = {},
) => {
  let providers = [];
  let discoveryError = null;
  try {
    const peers = await ctx.service.find({
      limit: normalizeLimit(discoverLimit),
    });
    providers = (peers || []).map((peer) => peer?.id).filter(Boolean);
  } catch (error) {
    discoveryError = {
      peerId: null,
      code: "service-discovery-failed",
      message: error?.message || String(error),
    };
  }

  const remote = await collectPosts(ctx, providers, { limit, timeout });
  // collectPosts 只面向远端提供者；自己的内容直接从本地 Store 读取。
  const localPosts = await myPosts(ctx, { limit: normalizeLimit(limit) });
  const localLikes = await localLikesPage(ctx, { limit: normalizeLimit(limit) });
  const best = new Map();
  const consider = (post) => {
    const key = `${post.authorId}:${post.id}`;
    const existing = best.get(key);
    if (!existing) {
      best.set(key, post);
      return;
    }
    const freshness = compareFreshness(post.record, existing.record);
    if (freshness > 0 || (freshness === 0 && !post.likedBy && existing.likedBy)) {
      best.set(key, post);
    }
  };
  for (const post of [...remote.posts, ...localPosts.records, ...localLikes.records]) {
    consider(post);
  }

  const errors = uniqueErrors([remote]);
  if (discoveryError) errors.push(discoveryError);
  return {
    posts: [...best.values()]
      .sort((a, b) => compareRecords(a.record, b.record))
      .slice(0, normalizeLimit(limit)),
    errors,
    partial: errors.length > 0,
  };
};

/** 只看我关注的人：汇总他们自己写的博客与他们点赞的帖子。 */
export const followingFeed = async (
  ctx,
  { limit = 20, timeout = 3000 } = {},
) => {
  const ids = await following(ctx);
  if (ids.length === 0) return { posts: [], errors: [], partial: false };
  return collectPosts(ctx, ids, { limit, timeout });
};
