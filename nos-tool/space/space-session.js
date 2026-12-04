const SPACE_APP = "noneos-space";
const COLLECTIONS = { profile: "profile", blog: "blog", follows: "follows", manifest: "manifest" };
const RELAYS = ["ws://localhost:8081", "ws://localhost:8082"];

let sessionPromise;

const withTimeout = (promise, ms, message = "timeout") =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);

const shortId = (id) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : "—");

export function getSpaceSession(load) {
  if (!sessionPromise) sessionPromise = createSession(load);
  return sessionPromise;
}

async function createSession(load) {
  const { PeerUser, PeerCredential, PeerCard } = await load("/nos/peer/index.js");
  const user = await PeerUser.ensure();
  const space = await user.store.open(SPACE_APP);
  let connected = false;

  for (const relay of RELAYS) {
    try {
      await user.connect(relay);
      connected = true;
    } catch {
      // 单条 Relay 不可用不阻塞本地空间
    }
  }
  try {
    await space.serve();
  } catch {
    // 无在线 Relay 时仍可使用本地 Space
  }

  const state = {
    user,
    space,
    connected,
    follows: [],
    posts: [],
    localPosts: [],
    plaza: [],
    profiles: new Map(),
  };

  await space.store.collection(COLLECTIONS.profile).put(
    user.card.toJSON(),
    { id: user.id },
  );

  async function loadLocalFollows() {
    const records = await space.store.collection(COLLECTIONS.follows).listLocal({ limit: 100 });
    state.follows = [];
    for (const record of records) {
      const credential = record.payload;
      if (!credential || !(await PeerCredential.verify(credential))) continue;
      if (credential.data?.kind !== "follow" || credential.data?.targetId !== credential.subjectId) continue;
      state.follows.push({ id: credential.subjectId, name: "" });
    }
  }

  async function loadState() {
    await loadLocalFollows();
    const followedIds = state.follows.map((item) => item.id);
    let providers = [];
    try {
      providers = await space.find();
    } catch {
      // 离线时只读缓存
    }

    const from = [...new Set([...followedIds, ...providers.map((peer) => peer.id)])];
    const empty = Promise.resolve({ records: [] });
    const [remoteBlog, remoteProfiles, cachedBlog, cachedProfiles] = await Promise.all([
      from.length ? space.store.queryPage({ from, collection: COLLECTIONS.blog, limit: 80 }) : empty,
      from.length ? space.store.queryPage({ from, collection: COLLECTIONS.profile, limit: 80 }) : empty,
      followedIds.length ? space.store.cache.queryPage({ from: followedIds, collection: COLLECTIONS.blog, limit: 80 }) : empty,
      followedIds.length ? space.store.cache.queryPage({ from: followedIds, collection: COLLECTIONS.profile, limit: 80 }) : empty,
    ]);

    state.profiles = new Map(
      [...remoteProfiles.records, ...cachedProfiles.records]
        .map((record) => [record.authorId, record.payload]),
    );

    await Promise.all(providers.map(async (peer) => {
      try {
        const record = await space.store.get(peer.id, COLLECTIONS.profile, peer.id, { timeout: 1000 });
        if (record?.payload && await PeerCard.verify(record.payload)) {
          state.profiles.set(peer.id, record.payload);
        }
      } catch {
        // 对方可能没有发布 profile
      }
    }));
    state.profiles.set(user.id, user.card.toJSON());

    const own = await space.store.collection(COLLECTIONS.blog).listLocal({ limit: 80 });
    state.localPosts = own.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const merged = new Map();
    for (const record of [...remoteBlog.records, ...cachedBlog.records, ...state.localPosts]) {
      if (record.authorId !== user.id && !followedIds.includes(record.authorId)) continue;
      merged.set(`${record.authorId}:${record.id}`, record);
    }
    state.posts = [...merged.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const plaza = new Map();
    for (const peer of providers) {
      const card = state.profiles.get(peer.id);
      plaza.set(peer.id, { id: peer.id, name: card?.name || "", bio: card?.bio || "", online: true });
    }
    for (const [authorId, payload] of state.profiles) {
      if (authorId === user.id || plaza.has(authorId)) continue;
      plaza.set(authorId, { id: authorId, name: payload?.name || "", bio: payload?.bio || "", online: false });
    }
    state.plaza = [...plaza.values()];
    state.connected = connected;
    return state;
  }

  async function publish(text) {
    const id = `post-${Date.now().toString(36)}`;
    await space.store.collection(COLLECTIONS.blog).put(
      { text, createdAt: new Date().toISOString() },
      { id },
    );
    return loadState();
  }

  async function follow(targetId) {
    if (!targetId) throw new Error("输入 userId");
    if (targetId === user.id) throw new Error("不能关注自己");
    if (state.follows.some((item) => item.id === targetId)) throw new Error("已经关注");

    const credential = await PeerCredential.issue({
      issuer: user.identity,
      subjectId: targetId,
      data: {
        kind: "follow",
        targetId,
        collections: [COLLECTIONS.profile, COLLECTIONS.blog],
        autoCache: true,
        since: new Date().toISOString(),
      },
    });
    await space.store.collection(COLLECTIONS.follows).put(credential, { id: targetId });
    state.follows.push({ id: targetId, name: "" });

    try {
      await withTimeout(
        space.store.cache.sync({ from: [targetId], collection: COLLECTIONS.blog, limit: 50, timeout: 1000 }),
        2500,
        "缓存 blog 超时",
      );
      await withTimeout(
        space.store.cache.sync({ from: [targetId], collection: COLLECTIONS.profile, limit: 10, timeout: 1000 }),
        1500,
        "缓存 profile 超时",
      );
      await space.store.cache.share({ from: [targetId], collection: COLLECTIONS.blog, ttl: 7 * 24 * 3600 * 1000 });
      await space.store.cache.share({ from: [targetId], collection: COLLECTIONS.profile, ttl: 7 * 24 * 3600 * 1000 });
    } catch {
      // 关注已写入；缓存可以稍后刷新
    }
    await updateManifest();
    return loadState();
  }

  async function unfollow(targetId) {
    await space.store.collection(COLLECTIONS.follows).delete(targetId);
    state.follows = state.follows.filter((item) => item.id !== targetId);
    return loadState();
  }

  async function saveCard(patch) {
    await user.updateCard(patch);
    await space.store.collection(COLLECTIONS.profile).put(user.card.toJSON(), { id: user.id });
    return loadState();
  }

  async function updateManifest() {
    if (!state.follows.length) return;
    await space.store.collection(COLLECTIONS.manifest).put(
      {
        version: 1,
        authors: state.follows.map((item) => ({
          authorId: item.id,
          collections: [COLLECTIONS.profile, COLLECTIONS.blog],
        })),
        updatedAt: new Date().toISOString(),
      },
      { id: "cache" },
    ).catch(() => {});
  }

  await loadState();
  return { state, loadState, publish, follow, unfollow, saveCard, shortId, SPACE_APP, COLLECTIONS };
}
