const RELAYS = ["ws://localhost:8081", "ws://localhost:8082"];
let sessionPromise;

export function getSpaceSession(load) {
  if (!sessionPromise) sessionPromise = createSpaceSession(load);
  return sessionPromise;
}

async function createSpaceSession(load) {
  const { Social, SOCIAL_APP_ID, SOCIAL_COLLECTIONS } = await load("/nos/social/index.js");
  const social = await Social.open();

  const session = {
    social,
    state: social.state,
    SPACE_APP: SOCIAL_APP_ID,
    COLLECTIONS: SOCIAL_COLLECTIONS,
    shortId: Social.shortId,
    loadState: () => social.refresh(),
    publish: (text) => social.publish(text),
    follow: (targetId) => social.follow(targetId),
    unfollow: (targetId) => social.unfollow(targetId),
    saveCard: (patch) => social.updateProfile(patch),
  };

  // 连接与远端同步放后台，页面先渲染本地 user.card
  (async () => {
    await social.connect(RELAYS);
    try { await social.serve(); } catch {}
    await social.refresh();
  })().catch(() => {});

  return session;
}
