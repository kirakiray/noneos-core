/**
 * nos-tool 网络实验共用的 PeerUser 双人连接与消息工具。
 *
 * 统一处理：创建/加载两个账号、连接 Relay、openApp、断开清理与对象 payload 解码。
 */
export const RELAY_URL = "ws://localhost:8081";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function connectPeerUser(account, relay = RELAY_URL) {
  const { PeerUser } = await import("/nos/peer/index.js");
  const user = await PeerUser.ensure(account);
  await user.connect(relay);
  return user;
}

export async function openPeerPair({ accounts, relay = RELAY_URL, appId = null } = {}) {
  if (!Array.isArray(accounts) || accounts.length < 2) {
    throw new TypeError("openPeerPair requires two account names");
  }
  let userA;
  let userB;
  try {
    userA = await connectPeerUser(accounts[0], relay);
    userB = await connectPeerUser(accounts[1], relay);
  } catch (err) {
    try { userA?.close(); } catch {}
    try { userB?.close(); } catch {}
    const error = new Error(
      `无法连接 Relay ${relay}：${err?.message || err}（请先运行 npm run relay）`,
    );
    error.cause = err;
    throw error;
  }
  const gameA = appId ? userA.openApp(appId) : null;
  const gameB = appId ? userB.openApp(appId) : null;
  return {
    userA,
    userB,
    gameA,
    gameB,
    relay,
    close() {
      try { gameA?.close(); } catch {}
      try { gameB?.close(); } catch {}
      try { userA.close(); } catch {}
      try { userB.close(); } catch {}
    },
  };
}

export const decodeAppMessage = (msg) => {
  try {
    return JSON.parse(new TextDecoder().decode(msg.data));
  } catch {
    return null;
  }
};
