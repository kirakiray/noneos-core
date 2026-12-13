/**
 * SharedWorker 入口（账号级）
 *
 * 同一个账号的所有标签页共享一个 Worker、一份身份/卡片；
 * Worker 内部按 Relay 建立多个 PeerHub / WebSocket，每个 Hub 仍有自己的 PeerSession。
 */
import { RelayMux } from "../relay/mux.js";
import { WebSocketTransport } from "../relay/websocket-transport.js";
import { PeerHub } from "./hub.js";
import { authenticateTransport } from "../auth.js";
import { identityFromKeys } from "../identity.js";
import { lookupPublicKey } from "../public-keys.js";
import { ensureIdentity } from "../identity-store.js";
import { normalizeAccount } from "../accounts.js";
import { PeerCard } from "../card.js";
import { getStorage } from "../../storage/main.js";

// TOFU pin：首次看到的公钥锁定，之后中继再返回不同公钥直接拒绝。
const publicKeyPins = getStorage("nos-peer-pins");

let localAccount = null;
let identityObject = null;
let identityPromise = null;
let localId = null;
let identityPublicKey = null;

const hubs = new Map(); // relayUrl -> { hub, transport, mux }
const hubPromises = new Map(); // relayUrl -> Promise<PeerHub>

const ensureIdentityObject = async ({ identity, account }) => {
  const requestedAccount = normalizeAccount(account);
  if (localAccount && requestedAccount !== localAccount) {
    throw new Error(
      `this SharedWorker is already bound to account "${localAccount}"`,
    );
  }
  if (identityObject) {
    if (identity?.userId && identity.userId !== identityObject.userId) {
      throw new Error("this SharedWorker is already bound to another identity");
    }
    return identityObject;
  }
  if (identityPromise) return identityPromise;

  if (identity && (!identity.publicKey || !identity.privateKey || !identity.userId)) {
    throw new Error("connect identity is incomplete");
  }

  localAccount = requestedAccount;
  identityPromise = (async () => {
    const object = identity
      ? await identityFromKeys(identity)
      : await ensureIdentity(requestedAccount);
    if (identity?.userId && identity.userId !== object.userId) {
      throw new Error("identity userId does not match its keys");
    }
    object.card = PeerCard.from(identity?.card ?? object.card).bindIdentity(object);
    if (!(await PeerCard.verify(object.card))) {
      await object.card.sign(object);
    }
    identityObject = object;
    localId = object.userId;
    identityPublicKey = object.publicKey;
    return object;
  })();

  identityPromise.catch(() => {
    identityPromise = null;
    localAccount = null;
  });
  return identityPromise;
};

const ensureHub = ({ url, identity, account } = {}) => {
  if (!url) throw new Error("connect requires a relay url");
  const requestedAccount = normalizeAccount(account);
  const requestedRelay = new URL(
    url,
    self.location?.href ?? "http://localhost",
  ).toString();

  const existing = hubs.get(requestedRelay);
  if (existing) return Promise.resolve(existing.hub);
  const pending = hubPromises.get(requestedRelay);
  if (pending) return pending;

  const promise = (async () => {
    const me = await ensureIdentityObject({
      identity,
      account: requestedAccount,
    });

    const transport = new WebSocketTransport(requestedRelay);
    let hub = null;
    let closed = false;

    transport.onClose(() => {
      if (closed) return;
      closed = true;
      const entry = hubs.get(requestedRelay);
      if (entry?.hub === hub) hubs.delete(requestedRelay);
      hub?.notifyTransportClose("relay closed");
      hub?.close("relay closed");
    });

    await transport.connect();
    await authenticateTransport({ transport, identity: me });
    const mux = new RelayMux({ transport, localId: me.userId });
    const resolvePublicKey = async (peerId) => {
      const publicKey = await lookupPublicKey({ transport, userId: peerId });
      const pinned = await publicKeyPins.getItem(peerId);
      if (pinned && pinned !== publicKey) {
        throw new Error(`public key for ${peerId} changed`);
      }
      if (!pinned) await publicKeyPins.setItem(peerId, publicKey);
      return publicKey;
    };

    hub = new PeerHub({
      mux,
      transport,
      identity: me,
      account: requestedAccount,
      resolvePublicKey,
      onEmpty: () => {
        // 最后一个端口离开后给一个宽限期：
        // 新标签页可能正好在这时连同一个 Relay，不能立刻把 Hub/WS 关掉。
        setTimeout(() => {
          const entry = hubs.get(requestedRelay);
          if (entry?.hub !== hub || hub.portCount !== 0) return;
          hubs.delete(requestedRelay);
          hub.close("no tabs");
        }, 500);
      },
    });
    hubs.set(requestedRelay, { hub, transport, mux });
    return hub;
  })();

  hubPromises.set(requestedRelay, promise);
  return promise.finally(() => {
    if (hubPromises.get(requestedRelay) === promise) {
      hubPromises.delete(requestedRelay);
    }
  });
};

self.onconnect = (event) => {
  const port = event.ports[0];
  port.start();

  port.onmessage = async (messageEvent) => {
    const message = messageEvent.data;
    if (!message || typeof message !== "object") return;

    if (message.type === "connect") {
      try {
        const current = await ensureHub(message);
        port.postMessage({
          type: "connected",
          id: message.id,
          userId: localId,
          publicKey: identityPublicKey,
          account: localAccount,
          card: current.card,
        });
        current.registerPort(port);
      } catch (err) {
        port.postMessage({
          type: "connect-error",
          id: message.id,
          message: err?.message || String(err),
        });
      }
      return;
    }

    port.postMessage({
      type: "send-error",
      id: message.id,
      message: "hub is not connected",
    });
  };
};
