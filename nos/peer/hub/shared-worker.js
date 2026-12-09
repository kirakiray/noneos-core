/**
 * SharedWorker 入口（Stage 2）
 *
 * 所有标签页共享：一条 Relay WebSocket、一个 RelayMux、一个 PeerHub。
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

let hub = null;
let hubPromise = null;
let localId = null;
let identityPublicKey = null;
let localAccount = null;
let localRelayUrl = null;

const ensureHub = ({ url, identity, account }) => {
  const requestedAccount = normalizeAccount(account);
  if (!url) throw new Error("connect requires a relay url");
  const requestedRelay = new URL(url, self.location?.href ?? "http://localhost").toString();
  if (hub) {
    if (requestedAccount !== localAccount) {
      throw new Error(
        `this SharedWorker is already connected as account "${localAccount}"`,
      );
    }
    if (requestedRelay !== localRelayUrl) {
      throw new Error(`this SharedWorker is already connected to ${localRelayUrl}`);
    }
    return Promise.resolve(hub);
  }
  if (hubPromise) {
    if (requestedAccount !== localAccount) {
      throw new Error(
        `this SharedWorker is already connecting as account "${localAccount}"`,
      );
    }
    if (requestedRelay !== localRelayUrl) {
      throw new Error(`this SharedWorker is already connecting to ${localRelayUrl}`);
    }
    return hubPromise;
  }

  if (identity && (!identity.publicKey || !identity.privateKey || !identity.userId)) {
    throw new Error("connect identity is incomplete");
  }

  localAccount = requestedAccount;
  localRelayUrl = requestedRelay;
  hubPromise = (async () => {
    const wsUrl = new URL(url, self.location?.href ?? "http://localhost");
    const transport = new WebSocketTransport(wsUrl.toString());
    transport.onClose(() => {
      hub?.notifyTransportClose("relay closed");
      hub = null;
      hubPromise = null;
      localId = null;
      identityPublicKey = null;
      localAccount = null;
      localRelayUrl = null;
    });
    await transport.connect();
    const identityObject = identity
      ? await identityFromKeys(identity)
      : await ensureIdentity(requestedAccount);
    identityObject.card = PeerCard.from(
      identity?.card ?? identityObject.card,
    ).bindIdentity(identityObject);
    if (!(await PeerCard.verify(identityObject.card))) {
      await identityObject.card.sign(identityObject);
    }
    localId = identityObject.userId;
    identityPublicKey = identityObject.publicKey;
    await authenticateTransport({ transport, identity: identityObject });
    const mux = new RelayMux({ transport, localId });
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
      identity: identityObject,
      account: localAccount,
      resolvePublicKey,
    });
    return hub;
  })().catch((err) => {
    hubPromise = null;
    localAccount = null;
    localRelayUrl = null;
    throw err;
  });

  return hubPromise;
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

    if (!hub) {
      port.postMessage({
        type: "send-error",
        id: message.id,
        message: "hub is not connected",
      });
    }
  };
};
