/**
 * SharedWorker Hub 客户端（Stage 2）
 *
 * 页面侧只持有 MessagePort；连接、PeerSession、加密都在 hub 内。
 * 业务层通常使用 PeerRuntime / RelayNode 包装，只有需要直接操作端口时才用本类。
 * 同名客户端共享同一个账号级 SharedWorker。
 */
import { toBytes } from "../bytes.js";
import { normalizeAccount } from "../accounts.js";
import { PeerCard } from "../card.js";
import { RtcLeader, DEFAULT_RTC_CONFIG } from "../rtc/leader.js";

export class PeerHubClient {
  #worker;
  #port;
  #pending = new Map();
  #requestId = 1;
  #messageHandler = null;
  #peerHandler = null;
  #closed = false;
  #userId = null;
  #publicKey = null;
  #account = null;
  #card = null;
  #cardHandler = null;
  #closeHandler = null;
  #leader = null;
  #rtcConfig;

  constructor({
    url = "/nos/peer/hub/shared-worker.js",
    name = "noneos-peer",
    rtcConfig = DEFAULT_RTC_CONFIG,
  } = {}) {
    if (typeof SharedWorker === "undefined") {
      throw new Error("SharedWorker is not available");
    }
    this.#rtcConfig = rtcConfig;
    this.#worker = new SharedWorker(url, { type: "module", name });
    this.#port = this.#worker.port;
    this.#port.onmessage = (event) => this.#handle(event.data);
    this.#port.start();
    globalThis.addEventListener?.("pagehide", () => {
      this.#port.postMessage({ type: "disconnect" });
    });
  }

  onMessage(handler) {
    this.#messageHandler = handler;
    return () => {
      if (this.#messageHandler === handler) this.#messageHandler = null;
    };
  }

  /** 订阅远端会话状态（open / closed），供 PeerRuntime 维护 Peer 状态。 */
  onPeer(handler) {
    this.#peerHandler = handler;
    return () => {
      if (this.#peerHandler === handler) this.#peerHandler = null;
    };
  }

  /** 订阅远端用户卡片。 */
  onClose(handler) {
    this.#closeHandler = handler;
    return () => {
      if (this.#closeHandler === handler) this.#closeHandler = null;
    };
  }

  onCard(handler) {
    this.#cardHandler = handler;
    return () => {
      if (this.#cardHandler === handler) this.#cardHandler = null;
    };
  }

  request(type, payload = {}) {
    if (this.#closed) return Promise.reject(new Error("hub client is closed"));
    const id = this.#requestId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#port.postMessage({ type, id, ...payload });
    });
  }

  get userId() {
    return this.#userId;
  }

  get publicKey() {
    return this.#publicKey;
  }

  get account() {
    return this.#account;
  }

  get card() {
    return this.#card;
  }

  async connect({ url, identity, account } = {}) {
    if (identity && (!identity.publicKey || !identity.privateKey)) {
      throw new TypeError("identity must include publicKey and privateKey");
    }
    this.#account = normalizeAccount(account);
    if (identity) {
      this.#userId = identity.userId;
      this.#publicKey = identity.publicKey;
      this.#card = PeerCard.from(identity.card);
    }
    const info = await this.request("connect", {
      url,
      account: this.#account,
      identity: identity
        ? {
            userId: identity.userId,
            publicKey: identity.publicKey,
            privateKey: identity.privateKey,
            card: identity.card?.toJSON?.() ?? identity.card,
          }
        : undefined,
    });
    if (info?.userId) {
      this.#userId = info.userId;
      this.#publicKey = info.publicKey ?? this.#publicKey;
      this.#account = normalizeAccount(info.account ?? this.#account);
      if (info.card) this.#card = PeerCard.from(info.card);
    }
    return this;
  }

  send(peerId, data, { reliable = true, relayOnly = false } = {}) {
    return this.request("send", {
      peerId,
      data: toBytes(data),
      reliable,
      relayOnly: relayOnly === true,
    });
  }

  ping(peerId, { timeout = 3000 } = {}) {
    return this.request("ping", { peerId, timeout });
  }

  /** 请求为某个 peer 升级 RTC（实际由 leader 标签页执行）。 */
  requestRtc(peerId) {
    if (this.#closed) return Promise.reject(new Error("hub client is closed"));
    this.#port.postMessage({ type: "rtc-request", peerId });
    return Promise.resolve(true);
  }

  setCard(card) {
    return this.request("set-card", { card }).then((result) => {
      this.#card = PeerCard.from(result ?? card);
      return this.#card;
    });
  }

  registerServices(appIds) {
    return this.request("services-register", { appIds });
  }

  async lookupService(appId) {
    const result = await this.request("services-lookup", { appId });
    return result?.userIds || result || [];
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#port.postMessage({ type: "disconnect" });
    this.#leader?.close();
    this.#leader = null;
    for (const { reject } of this.#pending.values()) {
      reject(new Error("hub client closed"));
    }
    this.#pending.clear();
    this.#port.close();
  }

  #handle(message) {
    if (!message || typeof message !== "object") return;

    if (message.type === "hub-close") {
      this.#closed = true;
      for (const { reject } of this.#pending.values()) {
        reject(new Error(message.reason || "hub closed"));
      }
      this.#pending.clear();
      this.#closeHandler?.(message);
      this.#port.close?.();
      return;
    }

    if (message.type === "leader") {
      if (!this.#leader && this.#userId && typeof globalThis.RTCPeerConnection === "function") {
        this.#leader = new RtcLeader({
          localId: this.#userId,
          RTCPeerConnectionImpl: globalThis.RTCPeerConnection,
          rtcConfig: this.#rtcConfig,
          send: (payload) => this.#port.postMessage(payload),
        });
      }
      return;
    }

    if (message.type === "rtc-open") {
      this.#leader?.open(message.peerId);
      return;
    }
    if (message.type === "rtc-close") {
      this.#leader?.closePeer(message.peerId);
      return;
    }
    if (message.type === "rtc-frame") {
      this.#leader?.sendFrame(message.peerId, toBytes(message.frame));
      return;
    }
    if (message.type === "rtc-signal") {
      this.#leader?.handleSignal(message.peerId, message.signal);
      return;
    }
    if (message.type === "rtc-enabled") {
      return;
    }

    if (message.type === "card") {
      const card = PeerCard.from(message.card);
      // card 本身不携带 userId；Hub 已把 peerId 校验为它的 userId。
      card.userId = message.peerId;
      this.#cardHandler?.({ peerId: message.peerId, card });
      return;
    }

    if (message.type === "peer-open") {
      this.#peerHandler?.({ peerId: message.peerId, state: "open" });
      return;
    }
    if (message.type === "peer-close") {
      this.#peerHandler?.({
        peerId: message.peerId,
        state: "closed",
        reason: message.reason,
      });
      return;
    }

    if (message.type === "message") {
      this.#messageHandler?.(message.payload, {
        peerId: message.peerId,
        seq: message.seq,
        via: message.via,
      });
      return;
    }

    if (message.type === "connected") {
      if (message.userId) this.#userId = message.userId;
      if (message.publicKey) this.#publicKey = message.publicKey;
      if (message.account) this.#account = normalizeAccount(message.account);
      if (message.card) this.#card = PeerCard.from(message.card);
      const pending = this.#pending.get(message.id);
      if (pending) {
        this.#pending.delete(message.id);
        pending.resolve({
          userId: message.userId,
          publicKey: message.publicKey,
          account: this.#account,
          card: this.#card?.toJSON(),
        });
      }
      return;
    }

    if (message.type === "response") {
      const pending = this.#pending.get(message.id);
      if (pending) {
        this.#pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error));
        else pending.resolve(message.result);
      }
      return;
    }

    if (message.type === "sent") {
      const pending = this.#pending.get(message.id);
      if (pending) {
        this.#pending.delete(message.id);
        pending.resolve(message.result);
      }
      return;
    }

    if (message.type === "send-error" || message.type === "connect-error") {
      const pending = this.#pending.get(message.id);
      if (pending) {
        this.#pending.delete(message.id);
        pending.reject(new Error(message.message));
      }
    }
  }
}
