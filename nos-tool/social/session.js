const RELAYS = ["ws://localhost:8081", "ws://localhost:8082"];
let promise;

export function getSocial(load) {
  if (!promise) promise = create(load);
  return promise;
}

async function create(load) {
  const { Social } = await load("/nos/social/index.js");
  const social = await Social.open();

  // 页面先渲染本地资料，再后台连接和同步
  (async () => {
    await social.connect(RELAYS);
    try { await social.serve(); } catch {}
    await social.refresh();
  })().catch(() => {});

  return social;
}
