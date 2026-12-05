/**
 * Social：建立在 PeerUser + Store + PeerCredential 之上的通用社交模块。
 *
 * 默认使用 noneos-space：
 *   profile   PeerCard
 *   blog      微博/短内容
 *   follows   自签名关注凭证
 *   manifest  缓存清单
 *
 * 它不创建新的 Peer 连接，也不会自动连接 Relay；连接和部署仍由调用方控制。
 */
import { PeerUser, PeerCredential, PeerCard } from "../peer/index.js";

export const SOCIAL_APP_ID = "noneos-space";
export const SOCIAL_COLLECTIONS = Object.freeze({
  profile: "profile",
  blog: "blog",
  follows: "follows",
  manifest: "manifest",
});

const DEFAULT_TTL = 7 * 24 * 3600 * 1000;
const shortId = (id) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : "—");
const withTimeout = (promise, ms, message) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);

export class Social {
  #user;
  #space;
  #connected = false;
  #state;

  constructor({ user, space, appId = SOCIAL_APP_ID, collections = SOCIAL_COLLECTIONS } = {}) {
    if (!user) throw new TypeError("Social requires a PeerUser");
    if (!space) throw new TypeError("Social requires an opened PeerService");
    this.#user = user;
    this.#space = space;
    this.appId = appId;
    this.collections = collections;
    this.#state = {
      user,
      space,
      connected: false,
      follows: [],
      posts: [],
      localPosts: [],
      plaza: [],
      profiles: new Map(),
      relays: [],
    };
  }

  /**
   * 打开社交空间。默认账号由 PeerUser.ensure() 创建。
   * @param {object} [options]
   * @param {PeerUser} [options.user]
   * @param {string} [options.account]
   * @param {string} [options.appId]
   */
  static async open(options = {}) {
    const user = options.user || await PeerUser.ensure(options.account || "default");
    const space = await user.store.open(options.appId || SOCIAL_APP_ID);
    const social = new Social({
      user,
      space,
      appId: options.appId || SOCIAL_APP_ID,
      collections: { ...SOCIAL_COLLECTIONS, ...(options.collections || {}) },
    });
    await social.#publishProfile();
    if (options.serve !== false) {
      try { await social.serve(); } catch { /* 没有在线 Relay 时保留本地能力 */ }
    }
    return social;
  }

  get user() { return this.#user; }
  get space() { return this.#space; }
  get id() { return this.#user.id; }
  get profile() { return this.#user.card; }
  get state() { return this.#state; }
  get connected() { return this.#connected; }

  async #publishProfile() {
    await this.#space.store.collection(this.collections.profile).put(
      this.#user.card.toJSON(),
      { id: this.#user.id },
    );
  }

  async serve() {
    await this.#space.serve();
    return this;
  }

  async connect(relays = []) {
    const list = Array.isArray(relays) ? relays : [relays];
    for (const relay of list.filter(Boolean)) {
      try {
        await this.#user.connect(relay);
        this.#connected = true;
      } catch {
        // 单条 Relay 失败不影响其他连接
      }
    }
    this.#state.connected = this.#connected;
    return this;
  }

  async loadLocalFollows() {
    const records = await this.#space.store.collection(this.collections.follows).listLocal({ limit: 100 });
    const follows = [];
    for (const record of records) {
      const credential = record.payload;
      if (!credential || !(await PeerCredential.verify(credential))) continue;
      if (credential.data?.kind !== "follow") continue;
      if (credential.data?.targetId !== credential.subjectId) continue;
      follows.push({ id: credential.subjectId, name: "" });
    }
    this.#state.follows = follows;
    return follows;
  }

  async refresh({ limit = 80, profileLimit = 80 } = {}) {
    await this.loadLocalFollows();
    const followedIds = this.#state.follows.map((item) => item.id);
    let providers = [];
    try { providers = await this.#space.find(); } catch { /* 离线 */ }
    const from = [...new Set([...followedIds, ...providers.map((peer) => peer.id)])];
    const empty = Promise.resolve({ records: [] });

    const [remoteBlog, remoteProfiles, cachedBlog, cachedProfiles] = await Promise.all([
      from.length ? this.#space.store.queryPage({ from, collection: this.collections.blog, limit }) : empty,
      from.length ? this.#space.store.queryPage({ from, collection: this.collections.profile, limit: profileLimit }) : empty,
      followedIds.length ? this.#space.store.cache.queryPage({ from: followedIds, collection: this.collections.blog, limit }) : empty,
      followedIds.length ? this.#space.store.cache.queryPage({ from: followedIds, collection: this.collections.profile, limit: profileLimit }) : empty,
    ]);

    const profiles = new Map(
      [...remoteProfiles.records, ...cachedProfiles.records]
        .map((record) => [record.authorId, record.payload]),
    );

    await Promise.all(providers.map(async (peer) => {
      try {
        const sessionCard = peer.card?.toJSON?.() ?? peer.card;
        if (sessionCard && await PeerCard.verify(sessionCard)) profiles.set(peer.id, sessionCard);
      } catch { /* 卡片可能未交换 */ }
      try {
        const record = await this.#space.store.get(peer.id, this.collections.profile, peer.id, { timeout: 2000 });
        if (record?.payload && await PeerCard.verify(record.payload)) profiles.set(peer.id, record.payload);
      } catch { /* 对方可能没有 profile */ }
    }));
    profiles.set(this.#user.id, this.#user.card.toJSON());

    const own = await this.#space.store.collection(this.collections.blog).listLocal({ limit });
    const localPosts = own.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const merged = new Map();
    for (const record of [...remoteBlog.records, ...cachedBlog.records, ...localPosts]) {
      if (record.authorId !== this.#user.id && !followedIds.includes(record.authorId)) continue;
      merged.set(`${record.authorId}:${record.id}`, record);
    }
    const posts = [...merged.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const plaza = new Map();
    for (const peer of providers) {
      const card = profiles.get(peer.id);
      plaza.set(peer.id, {
        id: peer.id,
        name: card?.name || "",
        bio: card?.bio || "",
        online: true,
        relay: peer.relay || "",
      });
    }
    for (const [authorId, payload] of profiles) {
      if (authorId === this.#user.id || plaza.has(authorId)) continue;
      plaza.set(authorId, { id: authorId, name: payload?.name || "", bio: payload?.bio || "", online: false });
    }

    this.#state.follows = this.#state.follows.map((item) => ({
      ...item,
      name: profiles.get(item.id)?.name || item.name,
    }));
    this.#state.profiles = profiles;
    this.#state.localPosts = localPosts;
    this.#state.posts = posts;
    this.#state.plaza = [...plaza.values()];
    this.#state.connected = this.#connected;
    const relayStats = new Map(this.#user.relayStats.map((item) => [item.node.relay, item]));
    this.#state.relays = [...relayStats.entries()].map(([relay, item]) => ({
      relay,
      state: item.node.state,
      rtt: item.rtt,
      failureRate: item.failureRate,
    }));
    return this.#state;
  }

  async updateProfile(patch = {}) {
    await this.#user.updateCard(patch);
    await this.#publishProfile();
    this.#state.profiles.set(this.#user.id, this.#user.card.toJSON());
    return this.#user.card;
  }

  async publish(content, { id = `post-${Date.now().toString(36)}` } = {}) {
    const payload = typeof content === "string"
      ? { text: content, createdAt: new Date().toISOString() }
      : { createdAt: new Date().toISOString(), ...content };
    const record = await this.#space.store.collection(this.collections.blog).put(payload, { id });

    // 先让 UI 用本地记录立即渲染，远端同步放到后台
    this.#state.localPosts = [record, ...this.#state.localPosts.filter((item) => item.id !== id)];
    this.#state.posts = [record, ...this.#state.posts.filter((item) => item.id !== id)];
    Promise.resolve(this.refresh()).catch(() => {});
    return record;
  }

  async follow(targetId, {
    collections = [this.collections.profile, this.collections.blog],
    ttl = DEFAULT_TTL,
  } = {}) {
    if (!targetId) throw new Error("follow requires a userId");
    if (targetId === this.id) throw new Error("cannot follow yourself");
    if (this.#state.follows.some((item) => item.id === targetId)) {
      throw new Error("already following");
    }

    const credential = await PeerCredential.issue({
      issuer: this.#user.identity,
      subjectId: targetId,
      data: {
        kind: "follow",
        targetId,
        collections,
        autoCache: true,
        since: new Date().toISOString(),
      },
    });

    await this.#space.store.collection(this.collections.follows).put(credential, { id: targetId });
    this.#state.follows.push({ id: targetId, name: "" });

    try {
      for (const collection of collections) {
        await withTimeout(
          this.#space.store.cache.sync({
            from: [targetId],
            collection,
            limit: collection === this.collections.blog ? 50 : 10,
            timeout: 1000,
          }),
          collection === this.collections.blog ? 2500 : 1500,
          `cache sync timeout: ${collection}`,
        );
        await this.#space.store.cache.share({ from: [targetId], collection, ttl });
      }
    } catch {
      // 关注关系已写入，缓存可以稍后重试
    }

    await this.#updateManifest();
    await this.refresh();
    return credential;
  }

  async unfollow(targetId) {
    await this.#space.store.collection(this.collections.follows).delete(targetId);
    this.#state.follows = this.#state.follows.filter((item) => item.id !== targetId);
    return this.refresh();
  }

  async deletePost(id) {
    if (!id) throw new Error("deletePost requires an id");
    await this.#space.store.collection(this.collections.blog).delete(id);
    await this.refresh();
    return true;
  }

  async userPosts(authorId, { limit = 50 } = {}) {
    if (!authorId) throw new Error("userPosts requires an authorId");
    const [remote, cached] = await Promise.all([
      this.#space.store.queryPage({ from: [authorId], collection: this.collections.blog, limit }).catch(() => ({ records: [] })),
      this.#space.store.cache.queryPage({ from: [authorId], collection: this.collections.blog, limit }).catch(() => ({ records: [] })),
    ]);
    const merged = new Map();
    for (const record of [...remote.records, ...cached.records]) {
      if (record.authorId !== authorId) continue;
      merged.set(record.id, record);
    }
    return [...merged.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async readProfile(authorId) {
    if (authorId === this.id) return this.#user.card.toJSON();
    const cached = await this.#space.store.cache.get(authorId, this.collections.profile, authorId).catch(() => null);
    if (cached?.payload && await PeerCard.verify(cached.payload)) return cached.payload;
    try {
      const record = await this.#space.store.get(authorId, this.collections.profile, authorId, { timeout: 2000 });
      return record?.payload && await PeerCard.verify(record.payload) ? record.payload : null;
    } catch {
      return null;
    }
  }

  async plaza() {
    await this.refresh();
    return this.#state.plaza;
  }

  async feed(options = {}) {
    await this.refresh(options);
    return this.#state.posts;
  }

  async #updateManifest() {
    if (!this.#state.follows.length) return;
    await this.#space.store.collection(this.collections.manifest).put(
      {
        version: 1,
        authors: this.#state.follows.map((item) => ({
          authorId: item.id,
          collections: [this.collections.profile, this.collections.blog],
        })),
        updatedAt: new Date().toISOString(),
      },
      { id: "cache" },
    ).catch(() => {});
  }

  close() {
    this.#space.close();
  }

  static shortId = shortId;
}
