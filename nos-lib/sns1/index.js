/**
 * sns1 —— 建立 NoneOS Peer / Store 之上的试验性 SNS 领域层。
 *
 * API 尚不稳定，可能随试验结果调整或移除；不应把它当作稳定协议。
 * 它不新增传输或存储机制：资料、博客、关注和点赞全部是普通签名 Store 记录。
 */
import {
  PeerCard,
  compareFreshness,
  compareRecords,
  isValidRecordTime,
  verifyRecord,
} from "../../nos/peer/index.js";

export const SNS_APP_ID = "noneos-sns";
export const SNS_SCHEMA_VERSION = 1;
export const SNS_COLLECTIONS = Object.freeze({
  profiles: "profiles",
  posts: "posts",
  follows: "follows",
  likes: "likes",
});

const MAX_TITLE_LENGTH = 120;
const MAX_CONTENT_LENGTH = 50_000;
const MAX_LIMIT = 200;

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const normalizeUserId = (userId) => {
  if (typeof userId !== "string" || !userId.trim()) {
    throw new TypeError("SNS userId must be a non-empty string");
  }
  return userId.trim();
};

const normalizeLimit = (limit, fallback = 20) => {
  if (!Number.isInteger(limit)) return fallback;
  return Math.min(Math.max(limit, 1), MAX_LIMIT);
};

const readFollowingCount = (payload) => {
  const count = payload?.stats?.followingCount;
  return Number.isInteger(count) && count >= 0 ? count : null;
};

const cursorOfRecord = (record) => ({
  updatedAt: record.updatedAt,
  id: record.id,
  ...(record.authorId ? { authorId: record.authorId } : {}),
});

const uniqueErrors = (pages) => {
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

const normalizeDraft = (input, base = null, { partial = false } = {}) => {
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

const readPostPayload = (payload) => {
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

const followRecordId = (ownerId, targetId) =>
  `follow:${ownerId}:${targetId}`;

const likeRecordId = (ownerId, authorId, postId) =>
  `like:${ownerId}:${authorId}:${encodeURIComponent(postId)}`;

const originalPostRecord = (post) => post?.record ?? post;

export class Sns {
  #owner;
  #appId;
  #service;

  constructor(owner, appId, service) {
    if (!owner || typeof owner.id !== "string" || !owner.id) {
      throw new TypeError("Sns requires a PeerUser-like owner");
    }
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("Sns requires an appId");
    }
    if (!service?.store?.collection) {
      throw new TypeError("Sns requires a PeerService-like service");
    }
    this.#owner = owner;
    this.#appId = appId;
    this.#service = service;
  }

  /**
   * 为指定 PeerUser 打开 SNS 门面。默认使用公共的 noneos-sns 命名空间；
   * 传入其他 appId 可得到相互隔离的 SNS 实例。
   */
  static open(owner, { appId = SNS_APP_ID, storage } = {}) {
    if (typeof owner?.openApp !== "function" || typeof owner?.id !== "string") {
      throw new TypeError("Sns.open requires a PeerUser-like owner");
    }
    const service = owner.openApp(appId, storage ? { storage } : undefined);
    return new Sns(owner, appId, service);
  }

  get owner() {
    return this.#owner;
  }

  get appId() {
    return this.#appId;
  }

  get service() {
    return this.#service;
  }

  /** 当前用户的公开资料仍由现有的 PeerCard / PeerProfile 持有。 */
  get profile() {
    return this.#owner.card;
  }

  get #store() {
    return this.#service.store;
  }

  #collection(name) {
    return this.#store.collection(name);
  }

  async #readLocalPage(collectionName, { limit = 20, cursor = null } = {}) {
    const pageSize = normalizeLimit(limit);
    const records = await this.#collection(collectionName).listLocal({
      limit: pageSize,
      cursor,
    });
    return {
      records,
      nextCursor: records.length >= pageSize
        ? cursorOfRecord(records.at(-1))
        : null,
    };
  }

  async #profileFromRecord(record, expectedUserId) {
    if (
      !record
      || record.appId !== this.#appId
      || record.collection !== SNS_COLLECTIONS.profiles
      || record.authorId !== expectedUserId
      || record.deleted
      || !record.payload
      || record.payload.v !== SNS_SCHEMA_VERSION
      || !isValidRecordTime(record)
      || !(await verifyRecord(record))
    ) {
      return null;
    }
    const card = PeerCard.from(record.payload.card);
    if (
      card.userId !== expectedUserId
      || card.publicKey !== record.publicKey
      || !(await PeerCard.verify(card))
    ) {
      return null;
    }
    return card;
  }

  async #publishProfile(card = this.#owner.card) {
    if (!card || card.userId !== this.#owner.id) {
      throw new Error("SNS profile does not belong to the current user");
    }
    if (!(await PeerCard.verify(card))) {
      throw new Error("SNS profile requires a valid signed PeerCard");
    }

    const profiles = this.#collection(SNS_COLLECTIONS.profiles);
    const followingCount = (await this.#countFollowingFromRecords(this.#owner.id)).count;
    const existing = await profiles.getLocal(this.#owner.id);
    if (
      existing
      && !existing.deleted
      && existing.payload?.v === SNS_SCHEMA_VERSION
      && existing.payload?.card?.signature === card.signature
      && readFollowingCount(existing.payload) === followingCount
    ) {
      return card;
    }
    await profiles.put({
      v: SNS_SCHEMA_VERSION,
      card: card.toJSON(),
      stats: { followingCount },
    }, { id: this.#owner.id });
    return card;
  }

  /**
   * 让其他用户可以通过服务发现找到自己。
   * 同时发布当前签名资料，并开始响应 Store 查询。
   */
  async serve() {
    await this.#owner.profile?.ensureValid?.();
    await this.publishProfile();
    await this.#service.serve();
    return this;
  }

  /** 将当前用户已经签好名的 PeerCard 发布到 SNS profiles 集合。 */
  async publishProfile() {
    return this.#publishProfile();
  }

  /** 读取一个用户的签名资料。离线或不存在时返回 null。 */
  async profileOf(userId) {
    const targetId = normalizeUserId(userId);
    if (targetId === this.#owner.id) return this.#owner.card;

    const page = await this.#store.queryPage({
      from: [targetId],
      authors: [targetId],
      collection: SNS_COLLECTIONS.profiles,
      limit: 1,
    });
    for (const record of page.records) {
      const profile = await this.#profileFromRecord(record, targetId);
      if (profile) return profile;
    }

    // 已经建立 PeerSession 时，连接握手交换的卡片也可作为资料。
    const peerCard = this.#owner.peer?.(targetId)?.card;
    if (
      peerCard
      && peerCard.userId === targetId
      && await PeerCard.verify(peerCard)
    ) {
      return peerCard;
    }
    return null;
  }

  async #decodePost(record, likedBy) {
    if (
      !record
      || record.appId !== this.#appId
      || record.collection !== SNS_COLLECTIONS.posts
      || record.deleted
      || !record.id
      || !record.authorId
      || !isValidRecordTime(record)
      || !(await verifyRecord(record))
    ) {
      return null;
    }
    const content = readPostPayload(record.payload);
    if (!content) return null;
    return {
      id: record.id,
      authorId: record.authorId,
      title: content.title,
      content: content.content,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version: record.version,
      ...(likedBy ? { likedBy } : {}),
      record,
    };
  }

  async #decodeLikeRecord(record, expectedLiker = null) {
    if (
      !record
      || record.appId !== this.#appId
      || record.collection !== SNS_COLLECTIONS.likes
      || record.deleted
      || !record.payload
      || record.payload.v !== SNS_SCHEMA_VERSION
      || !isObject(record.payload.snapshot)
      || (expectedLiker && record.authorId !== expectedLiker)
      || !(await verifyRecord(record))
    ) {
      return null;
    }
    return this.#decodePost(record.payload.snapshot, record.authorId);
  }

  async #decodeFollowRecord(record, expectedFollower = null) {
    if (
      !record
      || record.appId !== this.#appId
      || record.collection !== SNS_COLLECTIONS.follows
      || record.deleted
      || !record.payload
      || record.payload.v !== SNS_SCHEMA_VERSION
      || typeof record.payload.targetId !== "string"
      || !record.payload.targetId
      || (expectedFollower && record.authorId !== expectedFollower)
      || !(await verifyRecord(record))
    ) {
      return null;
    }
    return {
      userId: record.payload.targetId,
      updatedAt: record.updatedAt,
      record,
    };
  }

  /** 发布一篇署名博客。返回已签名内容的 SnsPost 视图。 */
  async publishPost(input) {
    const draft = normalizeDraft(input);
    const record = await this.#collection(SNS_COLLECTIONS.posts).put({
      v: SNS_SCHEMA_VERSION,
      ...draft,
    }, { id: crypto.randomUUID() });
    return this.#decodePost(record, null);
  }

  /** 修改自己的一篇博客；未传入的字段保持不变。 */
  async editPost(postId, patch) {
    const id = normalizeUserId(postId);
    const posts = this.#collection(SNS_COLLECTIONS.posts);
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
    return this.#decodePost(record, null);
  }

  /** 删除自己的博客，写入标准 Store tombstone。 */
  async deletePost(postId) {
    const id = normalizeUserId(postId);
    const posts = this.#collection(SNS_COLLECTIONS.posts);
    const existing = await posts.getLocal(id);
    if (!existing || existing.deleted) return false;
    await posts.delete(id);
    return true;
  }

  /** 读取自己的博客，按更新时间从新到旧分页。 */
  async myPosts({ limit = 20, cursor = null } = {}) {
    const page = await this.#readLocalPage(SNS_COLLECTIONS.posts, { limit, cursor });
    const records = [];
    for (const raw of page.records) {
      const post = await this.#decodePost(raw, null);
      if (post) records.push(post);
    }
    return { records, nextCursor: page.nextCursor };
  }

  /** 主动关注一个用户。关注本身是我签名的本地 Store 记录。 */
  async follow(userId) {
    const targetId = normalizeUserId(userId);
    if (targetId === this.#owner.id) {
      throw new Error("SNS users cannot follow themselves");
    }
    const follows = this.#collection(SNS_COLLECTIONS.follows);
    const id = followRecordId(this.#owner.id, targetId);
    const existing = await follows.getLocal(id);
    if (existing && !existing.deleted) {
      await this.#publishProfile();
      return existing;
    }
    const record = await follows.put({
      v: SNS_SCHEMA_VERSION,
      targetId,
    }, { id });
    await this.#publishProfile();
    return record;
  }

  async unfollow(userId) {
    const targetId = normalizeUserId(userId);
    const follows = this.#collection(SNS_COLLECTIONS.follows);
    const id = followRecordId(this.#owner.id, targetId);
    const existing = await follows.getLocal(id);
    if (!existing || existing.deleted) return false;
    await follows.delete(id);
    await this.#publishProfile();
    return true;
  }

  async isFollowing(userId) {
    const targetId = normalizeUserId(userId);
    if (targetId === this.#owner.id) return false;
    const record = await this.#collection(SNS_COLLECTIONS.follows)
      .getLocal(followRecordId(this.#owner.id, targetId));
    return Boolean(
      record
      && !record.deleted
      && record.payload?.v === SNS_SCHEMA_VERSION
      && record.payload?.targetId === targetId,
    );
  }

  /** 返回我当前关注的 userId 列表，最新关注的排前面。 */
  async following() {
    const page = await this.#readLocalPage(SNS_COLLECTIONS.follows, { limit: MAX_LIMIT });
    return page.records
      .filter((record) =>
        !record.deleted
        && record.payload?.v === SNS_SCHEMA_VERSION
        && typeof record.payload?.targetId === "string")
      .map((record) => record.payload.targetId);
  }

  /**
   * 读取某个用户正在关注的人。返回目标用户 userId 的分页列表；
   * 自己调用时直接读本地，不发起网络请求。
   */
  async followingOf(userId, { limit = 20, cursor = null, timeout = 3000 } = {}) {
    const targetId = normalizeUserId(userId);
    if (targetId === this.#owner.id) {
      const page = await this.#readLocalPage(SNS_COLLECTIONS.follows, { limit, cursor });
      const records = [];
      for (const raw of page.records) {
        const follow = await this.#decodeFollowRecord(raw, this.#owner.id);
        if (follow) records.push(follow);
      }
      return { records, nextCursor: page.nextCursor, errors: [], partial: false };
    }

    const page = await this.#store.queryPage({
      from: [targetId],
      authors: [targetId],
      collection: SNS_COLLECTIONS.follows,
      limit,
      cursor,
      timeout,
    });
    const records = [];
    for (const raw of page.records) {
      const follow = await this.#decodeFollowRecord(raw, targetId);
      if (follow) records.push(follow);
    }
    return {
      records,
      nextCursor: page.nextCursor,
      errors: page.errors,
      partial: page.partial,
    };
  }

  async #countFollowingFromRecords(userId, { timeout = 3000 } = {}) {
    let count = 0;
    let cursor = null;
    const pages = [];
    do {
      const page = await this.followingOf(userId, {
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
  }

  async #localLikesPage({ limit = 20, cursor = null } = {}) {
    const page = await this.#readLocalPage(SNS_COLLECTIONS.likes, { limit, cursor });
    const records = [];
    for (const raw of page.records) {
      const post = await this.#decodeLikeRecord(raw, this.#owner.id);
      if (post) records.push(post);
    }
    return { records, nextCursor: page.nextCursor };
  }

  /**
   * 获取某个人的个人页面数据：
   * profile = 个人资料；followingCount = 关注数量；
   * posts = 自己写的博客；likes = 主动点赞过的帖子。
   * 自己调用时直接读本地，不发起网络请求。
   */
  async user(userId, { limit = 20, cursor = null, timeout = 3000 } = {}) {
    const targetId = normalizeUserId(userId);
    if (targetId === this.#owner.id) {
      const ownProfile = await this.#collection(SNS_COLLECTIONS.profiles)
        .getLocal(this.#owner.id);
      let followingCount = readFollowingCount(ownProfile?.payload);
      if (followingCount === null) {
        followingCount = (await this.#countFollowingFromRecords(this.#owner.id)).count;
      }
      return {
        profile: this.#owner.card,
        isFollowing: false,
        followingCount,
        posts: await this.myPosts({ limit, cursor }),
        likes: await this.#localLikesPage({ limit, cursor }),
        errors: [],
        partial: false,
      };
    }

    const [profilePage, postsPage, likesPage] = await Promise.all([
      this.#store.queryPage({
        from: [targetId],
        authors: [targetId],
        collection: SNS_COLLECTIONS.profiles,
        limit: 1,
        timeout,
      }),
      this.#store.queryPage({
        from: [targetId],
        authors: [targetId],
        collection: SNS_COLLECTIONS.posts,
        limit,
        cursor,
        timeout,
      }),
      this.#store.queryPage({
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
      profile = await this.#profileFromRecord(record, targetId);
      if (profile) {
        followingCount = readFollowingCount(record.payload);
        break;
      }
    }
    if (!profile) {
      const peerCard = this.#owner.peer?.(targetId)?.card;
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
      followingFallback = await this.#countFollowingFromRecords(targetId, { timeout });
      followingCount = followingFallback.count;
    }

    const posts = [];
    for (const record of postsPage.records) {
      const post = await this.#decodePost(record, null);
      if (post) posts.push(post);
    }
    const likes = [];
    for (const record of likesPage.records) {
      const post = await this.#decodeLikeRecord(record, targetId);
      if (post) likes.push(post);
    }

    const errors = uniqueErrors([profilePage, postsPage, likesPage, followingFallback]);
    return {
      profile,
      isFollowing: await this.isFollowing(targetId),
      followingCount,
      posts: { records: posts, nextCursor: postsPage.nextCursor },
      likes: { records: likes, nextCursor: likesPage.nextCursor },
      errors,
      partial: errors.length > 0,
    };
  }

  /** 读取某个用户主动点赞的帖子。 */
  async likedBy(userId, { limit = 20, cursor = null, timeout = 3000 } = {}) {
    const targetId = normalizeUserId(userId);
    if (targetId === this.#owner.id) {
      return {
        ...(await this.#localLikesPage({ limit, cursor })),
        errors: [],
        partial: false,
      };
    }

    const page = await this.#store.queryPage({
      from: [targetId],
      authors: [targetId],
      collection: SNS_COLLECTIONS.likes,
      limit,
      cursor,
      timeout,
    });
    const records = [];
    for (const raw of page.records) {
      const post = await this.#decodeLikeRecord(raw, targetId);
      if (post) records.push(post);
    }
    return {
      records,
      nextCursor: page.nextCursor,
      errors: page.errors,
      partial: page.partial,
    };
  }

  async #collectPosts(providerIds, { limit = 20, timeout = 3000 } = {}) {
    const pageSize = normalizeLimit(limit);
    const fetchLimit = normalizeLimit(Math.max(pageSize * 3, 20));
    const providers = [...new Set(providerIds)].filter((id) =>
      typeof id === "string" && id && id !== this.#owner.id);

    if (providers.length === 0) {
      return { posts: [], errors: [], partial: false };
    }

    const [postsPage, likesPage] = await Promise.all([
      this.#store.queryPage({
        from: providers,
        authors: providers,
        collection: SNS_COLLECTIONS.posts,
        limit: fetchLimit,
        timeout,
      }),
      this.#store.queryPage({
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
      consider(await this.#decodePost(record, null));
    }
    for (const record of likesPage.records) {
      consider(await this.#decodeLikeRecord(record, record.authorId));
    }

    const errors = uniqueErrors([postsPage, likesPage]);
    return {
      posts: [...best.values()]
        .sort((a, b) => compareRecords(a.record, b.record))
        .slice(0, pageSize),
      errors,
      partial: errors.length > 0,
    };
  }

  /**
   * 广场：合并本机内容 + 当前可发现的在线 SNS 服务提供者的 posts 与 likes。
   * 当前版本没有全局索引，只返回本次发现并查询到的结果，不做跨请求分页。
   */
  async square({ limit = 20, timeout = 3000, discoverLimit = 20 } = {}) {
    let providers = [];
    let discoveryError = null;
    try {
      const peers = await this.#service.find({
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

    const remote = await this.#collectPosts(providers, { limit, timeout });
    // #collectPosts 只面向远端提供者；自己的内容直接从本地 Store 读取。
    const localPosts = await this.myPosts({ limit: normalizeLimit(limit) });
    const localLikes = await this.#localLikesPage({ limit: normalizeLimit(limit) });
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
  }

  /** 只看我关注的人：汇总他们自己写的博客与他们点赞的帖子。 */
  async followingFeed({ limit = 20, timeout = 3000 } = {}) {
    const ids = await this.following();
    if (ids.length === 0) return { posts: [], errors: [], partial: false };
    return this.#collectPosts(ids, { limit, timeout });
  }

  /**
   * 主动点赞一篇博客，保存带原作者签名的帖子快照到自己的 likes 集合。
   * 这是用户主动行为，与是否关注原作者无关；重复点赞是幂等的。
   */
  async like(post) {
    const record = originalPostRecord(post);
    const normalized = await this.#decodePost(record, null);
    if (!normalized) throw new TypeError("like requires a valid SNS post");

    const likes = this.#collection(SNS_COLLECTIONS.likes);
    const id = likeRecordId(this.#owner.id, normalized.authorId, normalized.id);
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
  }

  /** 检查自己是否点赞过这篇博客。 */
  async isLiked(post) {
    const record = originalPostRecord(post);
    if (!record?.authorId || !record?.id) return false;
    const id = likeRecordId(this.#owner.id, record.authorId, record.id);
    const existing = await this.#collection(SNS_COLLECTIONS.likes).getLocal(id);
    return Boolean(existing && !existing.deleted && existing.payload?.v === SNS_SCHEMA_VERSION);
  }

  /** 取消自己的点赞；已经传给别人的快照无法撤回。 */
  async unlike(post) {
    const record = originalPostRecord(post);
    if (!record?.authorId || !record?.id) return false;
    const id = likeRecordId(this.#owner.id, record.authorId, record.id);
    const likes = this.#collection(SNS_COLLECTIONS.likes);
    const existing = await likes.getLocal(id);
    if (!existing || existing.deleted) return false;
    await likes.delete(id);
    return true;
  }

  close() {
    this.#service.close?.();
  }
}
