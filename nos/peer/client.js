/**
 * PeerClient：页面侧客户端。
 *
 * 与账号级 PeerCore（SharedWorker 或页面内降级实例）之间做 RPC 与事件分发。
 * 页面侧只有这一个客户端类：连接管理、选路、failover、重连都在 Core 内完成。
 *
 * 健壮性：
 * - 所有 RPC 带超时，Worker 死掉时请求会显式失败而不是永远悬挂
 * - pagehide 时向 Core 注销端口（老行为）；pageshow 时探活，端口失效则
 *   重建 Worker 并自动重连之前连接过的 Relay（修复 bfcache 恢复后悬挂）
 * - 无 SharedWorker 环境（iOS Safari）自动降级为页面内 Core
 */
import { Emitter } from "./emitter.js";
import { toBytes } from "./protocol/bytes.js";
import { normalizeAccount } from "./accounts.js";
import { PeerCard } from "./identity/card.js";
import { PeerCore } from "./core.js";
import { RtcLeader, DEFAULT_RTC_CONFIG } from "./rtc/rtc.js";

const REQUEST_TIMEOUT = 15000;
const RESURRECT_TIMEOUT = 2500;
const EVENTS = new Set([
  "message",
  "app-message",
  "app-transfer",
  "peer",
  "card",
  "state",
  "close",
]);

/** 无 SharedWorker 时使用的内存回环端口对。 */
const createLoopbackPair = () => {
  const make = () => ({
    onmessage: null,
    peer: null,
    started: true,
    postMessage(data) {
      const peer = this.peer;
      queueMicrotask(() => peer?.onmessage?.({ data }));
    },
    start() {},
    close() {},
  });
  const tabPort = make();
  const corePort = make();
  tabPort.peer = corePort;
  corePort.peer = tabPort;
  return { tabPort, corePort };
};

export class PeerClient {
  #name;
  #account;
  #rtcConfig;
  #forceLocal;
  #coreOptions;
  #eventTarget;

  #port = null;
  #core = null;
  #pending = new Map();
  #requestId = 1;
  #userId = null;
  #publicKey = null;
  #card = null;
  #relays = new Map();
  #identity = null;
  #leader = null;
  #leaderPending = false;
  #apps = new Set();
  #closed = false;
  #emitter = new Emitter();

  constructor({
    name = null,
    account = "default",
    rtcConfig = DEFAULT_RTC_CONFIG,
    forceLocal = false,
    coreOptions = null,
    eventTarget = globalThis,
  } = {}) {
    this.#name = name;
    this.#account = normalizeAccount(account);
    this.#rtcConfig = rtcConfig;
    this.#forceLocal = forceLocal;
    this.#coreOptions = coreOptions;
    // pagehide/pageshow 的监听目标；Node 测试注入 EventTarget 实例。
    this.#eventTarget = eventTarget;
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

  get isLeader() {
    return Boolean(this.#leader);
  }

  /** 是否已连接过至少一条 Relay。 */
  get connected() {
    return this.#relays.size > 0;
  }

  /** 连接状态聚合：idle / connecting / open / reconnecting / closed。 */
  get state() {
    if (this.#closed) return "closed";
    const states = [...this.#relays.values()];
    if (states.includes("reconnecting")) return "reconnecting";
    if (states.includes("open")) return "open";
    if (states.includes("connecting")) return "connecting";
    return states.length > 0 ? "closed" : "idle";
  }

  /** 本地降级模式下暴露 Core（测试用）。 */
  get core() {
    return this.#core;
  }

  on(type, handler) {
    if (!EVENTS.has(type)) {
      throw new TypeError(`unsupported PeerClient event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  /* --------------------------------- 连接 -------------------------------- */

  /**
   * 连接一条 Relay（可多次调用连接多条）。
   * identity 必须带私钥：页面加载身份后交给 Core 使用。
   */
  async connect({ url, identity, account, rtc, card = null } = {}) {
    if (identity && (!identity.publicKey || !identity.privateKey)) {
      throw new TypeError("identity must include publicKey and privateKey");
    }
    if (account) this.#account = normalizeAccount(account);
    if (identity) this.#identity = identity;

    const result = await this.request("connect", {
      url,
      account: this.#account,
      rtc,
      card: card?.toJSON?.() ?? card ?? this.#card?.toJSON?.() ?? this.#card ?? null,
      identity: identity
        ? {
            userId: identity.userId,
            publicKey: identity.publicKey,
            privateKey: identity.privateKey,
          }
        : undefined,
    });

    if (result?.userId) {
      this.#userId = result.userId;
      this.#publicKey = result.publicKey ?? this.#publicKey;
      this.#card = result.card ? PeerCard.from(result.card) : this.#card;
    }
    if (url) this.#relays.set(this.#normalizeUrl(url), "open");
    if (Array.isArray(result?.relays)) {
      for (const item of result.relays) {
        this.#relays.set(this.#normalizeUrl(item.url), item.state);
      }
    }
    if (this.#apps.size > 0) {
      await Promise.all(
        [...this.#apps].map((appId) =>
          this.request("app-subscribe", { appId }).catch(() => false),
        ),
      );
    }
    this.#maybeCreateLeader();
    return this;
  }

  /* ---------------------------------- RPC --------------------------------- */

  request(type, payload = {}, { timeout = REQUEST_TIMEOUT } = {}) {
    const port = this.#ensurePort();
    if (this.#closed) return Promise.reject(new Error("hub client is closed"));
    const id = this.#requestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`core request timeout: ${type}`));
      }, timeout);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      port.postMessage({ type, id, ...payload });
    });
  }

  send(peerId, data, { reliable = true, via = null } = {}) {
    return this.request("send", {
      peerId,
      data: toBytes(data),
      reliable,
      via: via === "relay" ? "relay" : null,
    });
  }

  ping(peerId, { timeout = 3000 } = {}) {
    return this.request("ping", { peerId, timeout });
  }

  setCard(card) {
    const value = card?.toJSON?.() ?? card;
    return this.request("set-card", { card: value }).then((result) => {
      this.#card = PeerCard.from(result ?? value);
      return this.#card;
    });
  }

  registerServices(appIds) {
    return this.request("services-register", { appIds });
  }

  /**
   * 订阅某个 appId 的应用级实时消息。连接建立前调用会记下来，
   * 等 connect 完成后自动补订阅（Core 重建后同样会重订）。
   */
  subscribeApp(appId) {
    if (typeof appId !== "string" || !appId) {
      return Promise.reject(new TypeError("appId must be a non-empty string"));
    }
    this.#apps.add(appId);
    if (!this.#identity) return Promise.resolve(false);
    return this.request("app-subscribe", { appId })
      .then(() => true)
      .catch(() => false);
  }

  unsubscribeApp(appId) {
    if (typeof appId !== "string" || !appId) {
      return Promise.reject(new TypeError("appId must be a non-empty string"));
    }
    this.#apps.delete(appId);
    if (!this.#identity) return Promise.resolve(false);
    return this.request("app-unsubscribe", { appId })
      .then(() => true)
      .catch(() => false);
  }

  async lookupService(appId, { limit = 10 } = {}) {
    const result = await this.request("services-lookup", { appId, limit });
    return Array.isArray(result) ? result : result?.userIds || [];
  }

  requestRtc(peerId) {
    if (this.#closed) return Promise.reject(new Error("hub client is closed"));
    this.#ensurePort().postMessage({ type: "request-rtc", peerId });
    return Promise.resolve(true);
  }

  relayStats() {
    return this.request("relay-stats");
  }

  probeNow() {
    return this.request("probe-now");
  }

  disconnectRelay(url) {
    this.#relays.delete(this.#normalizeUrl(url));
    return this.request("relay-disconnect", { url });
  }

  /** 模拟意外断开（Core 会指数退避自动重连）。测试与诊断用。 */
  dropRelay(url) {
    return this.request("relay-drop", { url });
  }

  reconnectRelay(url) {
    return this.request("relay-reconnect", { url });
  }

  snapshot() {
    return this.request("state");
  }

  close() {
    if (this.#closed && !this.#port) return;
    this.#closed = true;
    try {
      this.#port?.postMessage({ type: "disconnect" });
    } catch {
      // ignore
    }
    this.#leader?.close();
    this.#leader = null;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error("hub client closed"));
    }
    this.#pending.clear();
    this.#core?.close();
    this.#core = null;
    try {
      this.#port?.close?.();
    } catch {
      // ignore
    }
    this.#port = null;
  }

  /* --------------------------------- 内部 --------------------------------- */

  #normalizeUrl(url) {
    try {
      return new URL(url, globalThis.location?.href ?? "http://localhost").toString();
    } catch {
      return String(url);
    }
  }

  #ensurePort() {
    if (this.#port) return this.#port;

    if (!this.#forceLocal && typeof SharedWorker !== "undefined") {
      const worker = new SharedWorker("/nos/peer/worker.js", {
        type: "module",
        name: this.#name ?? `noneos-peer-${this.#account}`,
      });
      this.#port = worker.port;
    } else {
      // 页面内降级：Core 与本页同进程，回环端口对充当 MessagePort。
      this.#core = new PeerCore({
        account: this.#account,
        ...(this.#coreOptions ?? {}),
      });
      const { tabPort, corePort } = createLoopbackPair();
      this.#core.addPort(corePort);
      this.#port = tabPort;
    }

    this.#port.onmessage = (event) => this.#handle(event.data);
    this.#port.start?.();

    this.#eventTarget?.addEventListener?.("pagehide", () => {
      try {
        this.#port?.postMessage({ type: "disconnect" });
      } catch {
        // ignore
      }
    });
    this.#eventTarget?.addEventListener?.("pageshow", () => {
      this.#resurrect();
    });

    return this.#port;
  }

  /** pageshow 探活：端口失效（Worker 被 hub-close / 浏览器回收）则重建。
   *  注意 hub-close 之后 #closed 为真——恰恰更需要重建，不能提前返回。 */
  async #resurrect() {
    if (!this.#port) return;
    try {
      await this.request("state", {}, { timeout: RESURRECT_TIMEOUT });
    } catch {
      await this.#rebuild();
    }
  }

  async #rebuild() {
    const relays = [...this.#relays.keys()];
    const identity = this.#identity;
    const hadConnections = relays.length > 0;
    if (!identity || !hadConnections) return;

    // 旧端口已死：丢弃悬挂请求，重置状态后走全新连接。
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error("core replaced"));
    }
    this.#pending.clear();
    this.#leader?.close();
    this.#leader = null;
    this.#leaderPending = false;
    this.#closed = false;
    this.#port = null;
    this.#core = null;
    this.#userId = null;

    try {
      for (const url of relays) {
        await this.connect({
          url,
          identity,
          account: this.#account,
          card: this.#card,
        });
      }
    } catch (err) {
      console.warn("[PeerClient] resurrect failed:", err);
    }
  }

  #maybeCreateLeader() {
    if (!this.#leaderPending || this.#leader) return;
    if (!this.#userId || typeof globalThis.RTCPeerConnection !== "function") return;
    this.#leaderPending = false;
    this.#leader = new RtcLeader({
      localId: this.#userId,
      RTCPeerConnectionImpl: globalThis.RTCPeerConnection,
      rtcConfig: this.#rtcConfig,
      send: (payload) => {
        try {
          this.#port?.postMessage(payload);
        } catch {
          // ignore
        }
      },
    });
  }

  #handle(message) {
    if (!message || typeof message !== "object") return;

    if (message.type === "response") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
      return;
    }

    if (message.type === "hub-close") {
      this.#closed = true;
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(new Error(message.reason || "hub closed"));
      }
      this.#pending.clear();
      this.#emitter.emit("close", { reason: message.reason });
      return;
    }

    // RTC：core ↔ leader 标签页之间的帧与信令。
    if (message.type === "leader") {
      this.#leaderPending = true;
      this.#maybeCreateLeader();
      return;
    }
    if (message.type === "leader-lost") {
      this.#leader?.close();
      this.#leader = null;
      return;
    }
    if (this.#leader) {
      if (message.type === "rtc-open") {
        this.#leader.open(message.peerId);
        return;
      }
      if (message.type === "rtc-close") {
        this.#leader.closePeer(message.peerId);
        return;
      }
      if (message.type === "rtc-frame") {
        this.#leader.sendFrame(message.peerId, toBytes(message.frame));
        return;
      }
      if (message.type === "rtc-signal") {
        this.#leader.handleSignal(message.peerId, message.signal);
        return;
      }
    }

    if (message.type === "message") {
      this.#emitter.emit("message", {
        payload: message.payload,
        peerId: message.peerId,
        seq: message.seq,
        via: message.via,
      });
      return;
    }
    if (message.type === "app-message") {
      this.#emitter.emit("app-message", {
        appId: message.appId,
        peerId: message.peerId,
        channel: message.channel,
        data: toBytes(message.data ?? new Uint8Array(0)),
        meta: message.meta ?? null,
        reliable: message.reliable !== false,
        large: message.large === true,
        via: message.via,
        seq: message.seq ?? null,
        receivedAt: message.receivedAt,
      });
      return;
    }
    if (message.type === "app-transfer") {
      this.#emitter.emit("app-transfer", {
        appId: message.appId,
        peerId: message.peerId,
        transferId: message.transferId,
      });
      return;
    }
    if (message.type === "peer-open") {
      this.#emitter.emit("peer", { peerId: message.peerId, state: "open" });
      return;
    }
    if (message.type === "peer-close") {
      this.#emitter.emit("peer", {
        peerId: message.peerId,
        state: "closed",
        reason: message.reason,
      });
      return;
    }
    if (message.type === "card") {
      const card = PeerCard.from(message.card);
      // card 本身不携带 userId；Core 已把 peerId 校验为它的 userId。
      card.userId = message.peerId;
      this.#emitter.emit("card", { peerId: message.peerId, card });
      return;
    }
    if (message.type === "state") {
      if (message.relay) {
        this.#relays.set(this.#normalizeUrl(message.relay), message.state);
      }
      this.#emitter.emit("state", message);
    }
  }
}
