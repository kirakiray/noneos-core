/**
 * PeerCore：账号级连接核心（运行在 SharedWorker，或无 SharedWorker 环境的页面内）
 *
 * 职责（会话编排 + 端口协议；连接生命周期与 RTC 状态机已拆出）：
 * - 持有账号身份与 TOFU 公钥 pin
 * - 每 peer 一个 PeerSession + 一个 SecureLink（seq 空间全局唯一；
 *   多条 Relay / RTC 只是会话的候选链路，failover = 切换主链路 + 原 seq 重发）
 * - 通过 RelayPool（relay-pool.js）管理多条 Relay 连接
 * - 通过 RtcCoordinator（rtc-coordinator.js）协调 RTC 升级；
 *   真正的 RTCPeerConnection 在 leader 标签页的 RtcLeader 里
 * - Store 协议的应答方（账号内唯一，避免多标签页重复应答）
 * - 通过 MessagePort 与各标签页 RPC / 广播
 */
import { Emitter } from "./emitter.js";
import { toBytes } from "./protocol/bytes.js";
import { WebSocketTransport } from "./protocol/transport.js";
import { PeerSession } from "./protocol/session.js";
import { SecureLink } from "./protocol/secure-link.js";
import { authenticateTransport } from "./auth.js";
import { lookupPublicKey } from "./public-keys.js";
import { registerServices, lookupService } from "./services.js";
import { RelayPool } from "./relay-pool.js";
import { RtcCoordinator } from "./rtc/rtc-coordinator.js";
import { PeerCard } from "./identity/card.js";
import { PeerProfile } from "./profile.js";
import { ensureIdentity, identityFromKeys } from "./identity/identity.js";
import { normalizeAccount } from "./accounts.js";
import { getStorage } from "../storage/main.js";
import { StoreResponder } from "./store/store-wire.js";
import {
  APP_MAX_LARGE_MESSAGE_BYTES,
  APP_TRANSFER_KIND,
  AppError,
  decodeAppFrame,
  decodeAppTransferFrame,
  encodeAppTransferFrame,
  isAppFrame,
  isAppTransferFrame,
} from "./app/app-frame.js";

const APP = 0;
const CONTROL = 1;
const CARD = 2;
const VIA_RTC = 1;

const EMPTY_GRACE_MS = 500;
const MAX_HELLO_HISTORY = 8;
const APP_TRANSFER_IDLE_MS = 30000;
const APP_TRANSFER_MAX_PER_PEER = 8;
const APP_TRANSFER_MAX_TOTAL = 64;

export class PeerCore {
  #account;
  #identity = null;
  #profile = null;
  #identityPromise = null;
  #ports = new Set();
  #leaderPort = null;
  #pool;
  #rtc;
  #sessions = new Map();
  #serving = new Set();
  #appSubscriptions = new Map();
  #appTransfers = new Map();
  #pins;
  #helloHistory = new Map();
  #responder = null;
  #emptyTimer = null;
  #closed = false;
  #createTransport;
  #storage;
  #rtcAuto = true;

  constructor({
    account = "default",
    createTransport = null,
    storage = null,
    pins = null,
    rtcTimeout = 10000,
  } = {}) {
    this.#account = normalizeAccount(account);
    this.#createTransport = createTransport;
    this.#storage = storage;
    // TOFU 公钥 pin；测试可注入内存实现。
    this.#pins = pins ?? getStorage("nos-peer-pins");

    this.#pool = new RelayPool({
      createTransport,
      authenticate: ({ transport }) =>
        authenticateTransport({ transport, identity: this.#identity }),
      onMuxLink: (relayEntry, link) => this.#onMuxLink(relayEntry, link),
      getLocalId: () => this.#identity?.userId,
      getServing: () => [...this.#serving],
    });
    this.#pool.on("closed", (entry) => this.#handleRelayClosed(entry));
    this.#pool.on("state", (event) => this.#broadcast({ type: "state", ...event }));

    this.#rtc = new RtcCoordinator({
      getEntry: (peerId) => this.#sessions.get(peerId),
      onProxyPrimary: (peerId, proxy) => {
        const entry = this.#sessions.get(peerId);
        if (!entry) return;
        entry.rtcProxy = proxy;
        entry.secure.addLink(proxy);
        entry.secure.setPrimary(proxy);
      },
      onProxyGone: (peerId, proxy) => {
        const entry = this.#sessions.get(peerId);
        if (!entry) {
          if (proxy.state !== "closed") proxy.close();
          return;
        }
        entry.rtcProxy = null;
        entry.secure.removeLink(proxy);
        const next = this.#pickPrimary(entry);
        if (next) entry.secure.setPrimary(next);
        if (proxy.state !== "closed") proxy.close();
      },
      hasLeader: () => Boolean(this.#leaderPort) && !this.#closed,
      requestTimeout: rtcTimeout,
      sendToLeader: (message) => {
        try {
          this.#leaderPort?.postMessage(message);
        } catch {
          // leader 端口可能已销毁
        }
      },
    });
  }

  get account() {
    return this.#account;
  }

  /** 是否已关闭（Worker 用它判断是否需要重建 Core）。 */
  get closed() {
    return this.#closed;
  }

  get userId() {
    return this.#identity?.userId ?? null;
  }

  get card() {
    return this.#profile?.card?.toJSON?.() ?? null;
  }

  /* ------------------------------- 端口管理 ------------------------------- */

  /** Worker 入口：首条 connect RPC——绑定账号身份并注册端口。 */
  connectPort(port, message) {
    return this.#dispatch(port, { ...message, type: "connect" });
  }

  /** Worker 入口：除 connect 外的全部端口消息。 */
  handlePortMessage(port, message) {
    return this.#handlePortMessage(port, message);
  }

  addPort(port) {
    if (!port || typeof port.postMessage !== "function") {
      throw new TypeError("addPort requires a MessagePort-like object");
    }
    this.#ports.add(port);
    port.onmessage = (event) => this.#handlePortMessage(port, event.data);
    port.start?.();
    if (!this.#leaderPort) this.#setLeader(port);
    return () => this.removePort(port);
  }

  removePort(port) {
    if (!this.#ports.has(port)) return;
    this.#ports.delete(port);
    for (const [appId, ports] of this.#appSubscriptions) {
      ports.delete(port);
      if (ports.size === 0) this.#appSubscriptions.delete(appId);
    }
    this.#dropOrphanedAppTransfers();
    port.onmessage = null;
    if (this.#leaderPort === port) {
      // 旧 leader 的 PC 已不可信：它关闭 RtcLeader 后发出的 rtc-state
      // 可能永远到不了 Core（端口即将失效/标签页直接关闭），所以 Core
      // 必须主动撤掉全部 RTC 代理，而不是等它的关闭通知。
      this.#rtc.detachAll();
      try {
        port.postMessage({ type: "leader-lost" });
      } catch {
        // port may already be gone
      }
      this.#leaderPort = null;
      const next = this.#ports.values().next().value ?? null;
      if (next) this.#setLeader(next);
    }
    if (this.#ports.size === 0) {
      queueMicrotask(() => {
        if (this.#closed || this.#ports.size > 0) return;
        if (this.#emptyTimer) return;
        // 最后一个端口离开后的宽限期：新标签页可能正好在这时连上来。
        this.#emptyTimer = setTimeout(() => {
          this.#emptyTimer = null;
          if (!this.#closed && this.#ports.size === 0) this.#shutdown("no tabs");
        }, EMPTY_GRACE_MS);
        this.#emptyTimer.unref?.();
      });
    }
  }

  #setLeader(port) {
    this.#leaderPort = port;
    try {
      port.postMessage({ type: "leader" });
    } catch {
      return;
    }
    // 新 leader 需要为已申请 RTC 的 peer 重建 PC（旧 leader 的 PC 已随
    // detachAll 撤离）。
    this.#rtc.reRequestAll();
  }

  /* --------------------------------- RPC --------------------------------- */

  #handlePortMessage(port, message) {
    if (!message || typeof message !== "object") return;

    // 来自 leader 标签页的 RTC 消息（经 client 的 RtcLeader 转发）。
    if (
      message.type === "rtc-frame"
      || message.type === "rtc-signal"
      || message.type === "rtc-state"
    ) {
      this.#handleLeaderMessage(message);
      return;
    }

    if (message.type === "disconnect") {
      this.removePort(port);
      return;
    }

    this.#dispatchPortMessage(port, message);
  }

  async #dispatchPortMessage(port, message) {
    try {
      const result = await this.#dispatch(port, message);
      port.postMessage({ type: "response", id: message.id, result });
    } catch (err) {
      port.postMessage({
        type: "response",
        id: message.id,
        error: err?.message || String(err),
      });
    }
  }

  async #dispatch(port, message) {
    switch (message.type) {
      case "connect":
        return this.#connect(port, message);
      case "send":
        return this.send(message.peerId, message.data, {
          reliable: message.reliable !== false,
          via: message.via === "relay" ? "relay" : null,
        });
      case "ping":
        return this.ping(message.peerId, { timeout: message.timeout });
      case "set-card":
        return this.setCard(message.card);
      case "services-register":
        return this.registerServices(message.appIds);
      case "services-lookup":
        return this.lookupService(message.appId, { limit: message.limit });
      case "app-subscribe":
        return this.appSubscribe(port, message.appId);
      case "app-unsubscribe":
        return this.appUnsubscribe(port, message.appId);
      case "request-rtc":
        return this.requestRtc(message.peerId);
      case "relay-disconnect":
        return this.disconnectRelay(message.url);
      case "relay-drop":
        return this.dropRelay(message.url);
      case "relay-reconnect":
        return this.reconnectRelay(message.url);
      case "relay-stats":
        return this.relayStats();
      case "probe-now":
        return this.probeNow();
      case "state":
        // 已关闭的 Core 必须让探活失败，客户端才能走重建路径。
        if (this.#closed) throw new Error("PeerCore is closed");
        return this.snapshot();
      default:
        throw new Error(`unknown core message type: ${message.type}`);
    }
  }

  /** 首次连接：绑定账号身份，建立第一条 Relay，注册端口。 */
  async #connect(port, { url, account, identity, rtc, card } = {}) {
    const requestedAccount = normalizeAccount(account ?? this.#account);
    if (requestedAccount !== this.#account) {
      throw new Error(`this core is bound to account "${this.#account}"`);
    }
    // rtc 开关是账号级设置，以首次 connect 的取值为准（默认开启自动升级）。
    if (rtc === false) this.#rtcAuto = false;
    await this.#ensureIdentity(identity, card);
    if (url) await this.ensureRelay(url);
    this.addPort(port);
    return this.snapshot();
  }

  async #ensureIdentity(identity, card = null) {
    if (this.#identity) return this.#identity;
    if (this.#identityPromise) return this.#identityPromise;

    if (identity && (!identity.publicKey || !identity.privateKey || !identity.userId)) {
      throw new Error("connect identity is incomplete");
    }

    this.#identityPromise = (async () => {
      const object = identity
        ? await identityFromKeys(identity)
        : await ensureIdentity(this.#account);
      if (identity?.userId && identity.userId !== object.userId) {
        throw new Error("identity userId does not match its keys");
      }
      this.#identity = object;
      this.#profile = PeerProfile.fromIdentity(object, {
        card,
        account: this.#account,
        storage: this.#storage,
      });
      await this.#profile.ensureValid();
      this.#responder = new StoreResponder({
        identity: object,
        storage: this.#storage ?? undefined,
        send: (peerId, payload) => this.send(peerId, JSON.stringify(payload)),
      });
      return object;
    })();
    this.#identityPromise.catch(() => {
      this.#identityPromise = null;
    });
    return this.#identityPromise;
  }

  snapshot() {
    return {
      userId: this.userId,
      publicKey: this.#identity?.publicKey ?? null,
      account: this.#account,
      card: this.card,
      relays: this.#pool.allEntries(),
    };
  }

  /* ------------------------------ Relay 委托 ----------------------------- */

  normalizeRelayUrl(url) {
    return this.#pool.normalizeRelayUrl(url);
  }

  async ensureRelay(url) {
    if (!url) throw new Error("connect requires a relay url");
    if (this.#closed) throw new Error("PeerCore is closed");
    if (!this.#identity) await this.#ensureIdentity();
    return this.#pool.ensureRelay(url);
  }

  /** 连接意外丢失：切换/关闭受影响的会话（候选链路策略在 Core 这一层）。 */
  #handleRelayClosed(entry) {
    const reason = entry.permanent ? "relay disconnected" : "relay closed";
    for (const sessionEntry of this.#sessions.values()) {
      const link = sessionEntry.links.get(entry.url);
      if (!link) continue;
      // 必须先记录 primary 再 removeLink——removeLink 内部会把 primary
      // 指到剩余链路，之后再比较就永远不成立（死代码）。
      const wasPrimary = sessionEntry.secure.primary === link;
      sessionEntry.links.delete(entry.url);
      sessionEntry.secure.removeLink(link);
      if (wasPrimary) {
        const next = this.#pickPrimary(sessionEntry);
        if (next) {
          sessionEntry.secure.setPrimary(next);
        } else {
          // 没有任何候选链路：立即关闭会话并广播 peer-close，
          // 不要等心跳超时才让上层感知。
          sessionEntry.session.close(reason);
        }
      }
    }
  }

  async disconnectRelay(url) {
    return this.#pool.disconnectRelay(url);
  }

  /** 模拟意外断开（Core 指数退避自动重连）。测试与诊断用。 */
  async dropRelay(url) {
    return this.#pool.dropRelay(url);
  }

  async reconnectRelay(url) {
    return this.#pool.reconnectRelay(url);
  }

  relayStats() {
    return this.#pool.relayStats();
  }

  async probeNow() {
    return this.#pool.probeNow();
  }

  /* ------------------------------ 会话管理 ------------------------------ */

  #onMuxLink(relayEntry, link) {
    const peerId = link.remoteId;
    let entry = this.#sessions.get(peerId);
    if (!entry) {
      this.#createSession(peerId, link, relayEntry.url);
      return;
    }
    // 已有会话：新链路只是多一条候选。
    if (!entry.links.has(relayEntry.url)) {
      entry.links.set(relayEntry.url, link);
      entry.secure.addLink(link);
    }
  }

  #createSession(peerId, initialLink, initialRelayUrl) {
    // 幂等保护：mux.link() 的同步 onLink 回调可能已抢先为同一 peer 创建
    // 会话（发送路径先建链、入站路径后到）；此时并入新链路即可，
    // 绝不能创建第二个会话——孤儿会话的重试 hello 会触发密钥轮换风暴。
    const existing = this.#sessions.get(peerId);
    if (existing) {
      if (!existing.links.has(initialRelayUrl)) {
        existing.links.set(initialRelayUrl, initialLink);
        existing.secure.addLink(initialLink);
      }
      return existing;
    }

    const secure = new SecureLink({
      identity: this.#identity,
      remoteId: peerId,
      resolvePublicKey: (id) => this.#resolvePublicKey(id),
      isReplayedHello: (ephemeral) =>
        this.#helloHistory.get(peerId)?.has(ephemeral) ?? false,
      onHandshake: ({ rotated, ephemeralPublicKey }) => {
        let history = this.#helloHistory.get(peerId);
        if (!history) {
          history = new Set();
          this.#helloHistory.set(peerId, history);
        }
        history.add(ephemeralPublicKey);
        if (history.size > MAX_HELLO_HISTORY) {
          history.delete(history.values().next().value);
        }
        if (rotated) entry.session.resync();
      },
    });

    const session = new PeerSession({ link: secure });
    const entry = {
      peerId,
      secure,
      session,
      links: new Map([[initialRelayUrl, initialLink]]),
      rtcProxy: null,
    };

    session.onMessage((payload, meta) => this.#onSessionMessage(entry, payload, meta));
    session.onClose(({ reason }) => this.#handleSessionClose(entry, reason));

    secure.addLink(initialLink);
    session.start();
    this.#sessions.set(peerId, entry);
    this.#broadcast({ type: "peer-open", peerId });
    this.#sendCard(peerId).catch((err) => {
      if (this.#sessions.get(peerId) === entry) {
        console.warn("[PeerCore] send card failed:", err);
      }
    });
    // 自动 RTC 升级可经 connect({ rtc: false }) 关闭；显式 requestRtc 不受影响。
    // auto: true 必须传——Coordinator 靠它把意图记入 #requested，
    // leader 切换后的 reRequestAll() 才会重建。
    if (this.#rtcAuto) this.#rtc.request(peerId, { auto: true });
    return entry;
  }

  #handleSessionClose(entry, reason) {
    if (this.#sessions.get(entry.peerId) !== entry) return;
    this.#sessions.delete(entry.peerId);
    // 会话已从 map 移除：forget 清掉 pending/requested/proxy——
    // 只 detach 的话，PC 建连失败场景下 pending 会永久卡死同一 peer。
    const hadProxy = Boolean(entry.rtcProxy);
    this.#rtc.forget(entry.peerId);
    if (hadProxy) {
      try {
        this.#leaderPort?.postMessage({ type: "rtc-close", peerId: entry.peerId });
      } catch {
        // leader 端口可能已销毁
      }
    }
    if (!this.#closed) {
      this.#broadcast({ type: "peer-close", peerId: entry.peerId, reason });
    }
  }

  /** 为会话补齐所有已连接 Relay 上的候选链路。 */
  #ensureCandidates(entry) {
    for (const relayEntry of this.#pool.openEntries()) {
      if (entry.links.has(relayEntry.url)) continue;
      const link = relayEntry.mux.link(entry.peerId);
      entry.links.set(relayEntry.url, link);
      entry.secure.addLink(link);
    }
  }

  /** 主链路选择：RTC 代理 > 有 RTT 统计的最快 Relay > 任意候选。 */
  #pickPrimary(entry) {
    if (entry.rtcProxy && entry.rtcProxy.state === "open") return entry.rtcProxy;
    const relayEntries = this.#pool
      .openEntries()
      .filter((relayEntry) => entry.links.has(relayEntry.url));
    for (const relayEntry of relayEntries) {
      const link = entry.links.get(relayEntry.url);
      if (link && link.state === "open") return link;
    }
    return null;
  }

  /* ------------------------------ 发送与接收 ----------------------------- */

  #wrapApp(data, viaRtc = false) {
    const payload = toBytes(data);
    const out = new Uint8Array(payload.byteLength + 2);
    out[0] = APP;
    out[1] = viaRtc ? VIA_RTC : 0;
    out.set(payload, 2);
    return out;
  }

  async send(peerId, data, { reliable = true, via = null } = {}) {
    if (this.#closed) throw new Error("PeerCore is closed");
    if (typeof peerId !== "string" || !peerId) {
      throw new TypeError("peerId must be a non-empty string");
    }
    if (!this.#identity) await this.#ensureIdentity();

    const entry = this.#sessions.get(peerId) ?? this.#createSessionOnDemand(peerId);
    this.#ensureCandidates(entry);

    // 主链路不可用时先换到可用候选，本次发送直接走新主链路。
    if (entry.secure.primary?.state !== "open") {
      const next = this.#pickPrimary(entry);
      if (!next) throw new Error("PeerCore has no open connection");
      entry.secure.setPrimary(next);
    }

    const payload = this.#wrapApp(data, entry.rtcProxy && via !== "relay");
    if (entry.session.state !== "open") {
      throw new Error(`cannot send in state "${entry.session.state}"`);
    }
    const pending = entry.session.send(payload, {
      via: via === "relay"
        ? (frame) => entry.secure.sendThrough(this.#relayLinkFor(entry), frame)
        : null,
    });

    // 第一版 reliable:false 仍走可靠有序会话，只是不等 ACK、立即返回。
    if (reliable === false) {
      pending.catch((err) => {
        if (!this.#closed) console.warn("[PeerCore] best-effort send failed:", err);
      });
      if (via !== "relay" && this.#rtcAuto) this.#rtc.request(peerId, { auto: true });
      return { seq: null, acked: false, attempts: 0 };
    }

    const result = await pending;

    // 成功发送后为该 peer 申请一次 RTC 升级（由 leader 标签页实际建连）。
    if (via !== "relay" && this.#rtcAuto) this.#rtc.request(peerId, { auto: true });
    return result;
  }

  #createSessionOnDemand(peerId) {
    const relayEntries = this.#pool.openEntries();
    if (relayEntries.length === 0) {
      throw new Error("PeerCore has no open connection");
    }
    const relayEntry = relayEntries[0];
    const link = relayEntry.mux.link(peerId);
    return this.#createSession(peerId, link, relayEntry.url);
  }

  /** 找到一条可用于强制 Relay 发送的候选链路。 */
  #relayLinkFor(entry) {
    const current = entry.secure.primary;
    const isRelayLink = current && [...entry.links.values()].includes(current);
    if (current && isRelayLink && current.state === "open") return current;
    for (const link of entry.links.values()) {
      if (link.state === "open") return link;
    }
    throw new Error("no relay link available");
  }

  async ping(peerId, { timeout = 3000 } = {}) {
    if (this.#closed) throw new Error("PeerCore is closed");
    const entry = this.#sessions.get(peerId) ?? this.#createSessionOnDemand(peerId);
    this.#ensureCandidates(entry);
    const rtt = await entry.session.ping({ timeout });
    return {
      rtt,
      transport: entry.rtcProxy ? "rtc" : "relay",
    };
  }

  async #onSessionMessage(entry, payload, meta = {}) {
    if (payload.byteLength === 0) return;

    if (payload[0] === CONTROL) {
      if (!this.#leaderPort) return;
      try {
        const signal = JSON.parse(new TextDecoder().decode(payload.subarray(1)));
        this.#leaderPort.postMessage({ type: "rtc-signal", peerId: entry.peerId, signal });
      } catch (err) {
        console.warn("[PeerCore] invalid control message:", err);
      }
      return;
    }

    if (payload[0] === CARD) {
      try {
        const card = PeerCard.from(
          JSON.parse(new TextDecoder().decode(payload.subarray(1))),
        );
        // userId 必须与已认证 peerId 一致，且与 publicKey、签名互相吻合。
        if (card.userId !== entry.peerId || !(await PeerCard.verify(card))) {
          console.warn("[PeerCore] rejected invalid card from", entry.peerId);
          return;
        }
        this.#broadcast({ type: "card", peerId: entry.peerId, card: card.toJSON() });
      } catch (err) {
        console.warn("[PeerCore] invalid card message:", err);
      }
      return;
    }

    const business = payload.subarray(2);
    if (isAppFrame(business)) {
      let frame;
      try {
        frame = decodeAppFrame(business);
      } catch (err) {
        if (!(err instanceof AppError)) {
          console.warn("[PeerCore] invalid app frame:", err);
        } else {
          console.warn(`[PeerCore] rejected app frame (${err.code}): ${err.message}`);
        }
        return;
      }
      this.#deliverAppMessage(entry.peerId, frame, {
        seq: meta.seq ?? null,
        via: payload[1] === VIA_RTC ? "rtc" : "relay",
      });
      return;
    }
    if (isAppTransferFrame(business)) {
      let frame;
      try {
        frame = decodeAppTransferFrame(business);
      } catch (err) {
        if (!(err instanceof AppError)) {
          console.warn("[PeerCore] invalid app transfer frame:", err);
        } else {
          console.warn(`[PeerCore] rejected app transfer frame (${err.code}): ${err.message}`);
        }
        return;
      }
      this.#handleAppTransferFrame(entry.peerId, frame, {
        via: payload[1] === VIA_RTC ? "rtc" : "relay",
      });
      return;
    }
    // Store 协议的查询/读取由账号内唯一的 Responder 应答；其余广播给所有标签页。
    let storeData = null;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(business));
      if (parsed && typeof parsed === "object" && parsed.__noneosStore === 1) {
        storeData = parsed;
      }
    } catch {
      // 普通业务消息不要求是 JSON
    }
    if (storeData && (await this.#responder?.handle(entry.peerId, storeData))) {
      return;
    }

    this.#broadcast({
      type: "message",
      peerId: entry.peerId,
      seq: meta.seq ?? null,
      via: payload[1] === VIA_RTC ? "rtc" : "relay",
      payload: business,
    });
  }

  #broadcast(message) {
    for (const port of this.#ports) {
      try {
        port.postMessage(message);
      } catch (err) {
        console.error("[PeerCore] postMessage failed:", err);
      }
    }
  }

  /* --------------------------- 应用级实时消息 --------------------------- */

  async appSubscribe(port, appId) {
    if (this.#closed) throw new Error("PeerCore is closed");
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("appId must be a non-empty string");
    }
    let ports = this.#appSubscriptions.get(appId);
    if (!ports) {
      ports = new Set();
      this.#appSubscriptions.set(appId, ports);
    }
    ports.add(port);
    return true;
  }

  async appUnsubscribe(port, appId) {
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("appId must be a non-empty string");
    }
    const ports = this.#appSubscriptions.get(appId);
    if (!ports) return false;
    const removed = ports.delete(port);
    if (ports.size === 0) this.#appSubscriptions.delete(appId);
    if (ports.size === 0) this.#dropOrphanedAppTransfers();
    return removed;
  }

  #deliverAppMessage(peerId, frame, meta) {
    const ports = this.#appSubscriptions.get(frame.appId);
    if (!ports || ports.size === 0) return;
    const message = {
      type: "app-message",
      appId: frame.appId,
      peerId,
      seq: meta.seq ?? null,
      via: meta.via,
      channel: frame.channel,
      data: frame.data,
      meta: frame.meta,
      reliable: frame.reliable,
      large: frame.large === true,
      receivedAt: Date.now(),
    };
    for (const port of [...ports]) {
      try {
        port.postMessage(message);
      } catch (err) {
        console.error("[PeerCore] app postMessage failed:", err);
      }
    }
  }

  #appTransferKey(peerId, appId, transferId) {
    return `${peerId}\u0000${appId}\u0000${transferId}`;
  }

  #handleAppTransferFrame(peerId, frame, meta) {
    if (frame.kind === APP_TRANSFER_KIND.ACK) {
      this.#deliverAppTransferAck(peerId, frame);
      return;
    }
    const ports = this.#appSubscriptions.get(frame.appId);
    if (!ports || ports.size === 0) return;
    const key = this.#appTransferKey(peerId, frame.appId, frame.transferId);
    if (frame.kind === APP_TRANSFER_KIND.ABORT) {
      this.#dropAppTransfer(key);
      return;
    }
    if (frame.kind === APP_TRANSFER_KIND.BEGIN) {
      if (this.#appTransfers.size >= APP_TRANSFER_MAX_TOTAL) return;
      let peerTransfers = 0;
      for (const item of this.#appTransfers.values()) {
        if (item.peerId === peerId) peerTransfers += 1;
      }
      if (peerTransfers >= APP_TRANSFER_MAX_PER_PEER) return;
      if (this.#appTransfers.has(key)) this.#dropAppTransfer(key);
      const metaBytes = frame.meta
        ? new TextEncoder().encode(JSON.stringify(frame.meta)).byteLength
        : 0;
      if (frame.totalBytes + metaBytes > APP_MAX_LARGE_MESSAGE_BYTES) return;
      const timer = setTimeout(() => this.#dropAppTransfer(key), APP_TRANSFER_IDLE_MS);
      timer.unref?.();
      const transfer = {
        key,
        peerId,
        appId: frame.appId,
        channel: frame.channel,
        transferId: frame.transferId,
        totalBytes: frame.totalBytes,
        chunkCount: frame.chunkCount,
        chunks: new Array(frame.chunkCount),
        received: 0,
        bytesReceived: 0,
        meta: frame.meta,
        via: meta.via,
        timer,
      };
      this.#appTransfers.set(key, transfer);
      if (frame.chunkCount === 0) this.#finishAppTransfer(transfer);
      return;
    }
    if (frame.kind === APP_TRANSFER_KIND.CHUNK) {
      const transfer = this.#appTransfers.get(key);
      if (!transfer) return;
      if (frame.chunkIndex >= transfer.chunkCount) return;
      if (transfer.chunks[frame.chunkIndex]) return;
      transfer.chunks[frame.chunkIndex] = frame.data;
      transfer.received += 1;
      transfer.bytesReceived += frame.data.byteLength;
      transfer.via = meta.via ?? transfer.via;
      if (transfer.received === transfer.chunkCount) {
        this.#finishAppTransfer(transfer);
      }
    }
  }

  #finishAppTransfer(transfer) {
    this.#dropAppTransfer(transfer.key);
    if (
      transfer.received !== transfer.chunkCount
      || transfer.bytesReceived !== transfer.totalBytes
    ) return;
    const data = new Uint8Array(transfer.totalBytes);
    let offset = 0;
    for (const chunk of transfer.chunks) {
      if (!chunk) return;
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const ack = encodeAppTransferFrame({
      kind: APP_TRANSFER_KIND.ACK,
      appId: transfer.appId,
      channel: transfer.channel,
      transferId: transfer.transferId,
    });
    this.send(transfer.peerId, ack).catch((err) => {
      if (!this.#closed) console.warn("[PeerCore] send app transfer ack failed:", err);
    });
    this.#deliverAppMessage(transfer.peerId, {
      appId: transfer.appId,
      channel: transfer.channel,
      meta: transfer.meta,
      data,
      reliable: true,
      large: true,
    }, { seq: null, via: transfer.via });
  }

  #dropAppTransfer(key) {
    const transfer = this.#appTransfers.get(key);
    if (!transfer) return;
    if (transfer.timer) clearTimeout(transfer.timer);
    this.#appTransfers.delete(key);
  }

  #dropOrphanedAppTransfers() {
    for (const [key, transfer] of [...this.#appTransfers]) {
      const ports = this.#appSubscriptions.get(transfer.appId);
      if (!ports || ports.size === 0) this.#dropAppTransfer(key);
    }
  }

  #clearAppTransfers() {
    for (const key of [...this.#appTransfers.keys()]) this.#dropAppTransfer(key);
  }

  #deliverAppTransferAck(peerId, frame) {
    const ports = this.#appSubscriptions.get(frame.appId);
    if (!ports || ports.size === 0) return;
    const message = {
      type: "app-transfer",
      appId: frame.appId,
      peerId,
      transferId: frame.transferId,
    };
    for (const port of [...ports]) {
      try {
        port.postMessage(message);
      } catch (err) {
        console.error("[PeerCore] app transfer postMessage failed:", err);
      }
    }
  }

  /* ----------------------------- 卡片与服务 ----------------------------- */

  async setCard(card) {
    if (!this.#identity) await this.#ensureIdentity();
    if (!this.#profile) throw new Error("PeerCore has no profile");
    await this.#profile.setCard(card);
    for (const peerId of this.#sessions.keys()) {
      this.#sendCard(peerId).catch((err) => {
        if (!this.#closed) console.warn("[PeerCore] send card failed:", err);
      });
    }
    return this.#profile.card.toJSON();
  }

  async #sendCard(peerId) {
    const profile = this.#profile;
    if (!profile) return;
    const entry = this.#sessions.get(peerId);
    if (!entry) return;
    const card = await profile.ensureValid();
    const json = new TextEncoder().encode(JSON.stringify(card.toJSON()));
    const payload = new Uint8Array(json.byteLength + 1);
    payload[0] = CARD;
    payload.set(json, 1);
    return entry.session.send(payload);
  }

  /** 声明本账号提供的服务；Core 负责累积并在重连后重注册。 */
  async registerServices(appIds) {
    if (!Array.isArray(appIds)) throw new TypeError("appIds must be an array");
    const list = appIds.filter((id) => typeof id === "string" && id);
    for (const appId of list) this.#serving.add(appId);
    const results = await Promise.allSettled(
      this.#pool.openEntries().map((entry) =>
        registerServices({ transport: entry.transport, appIds: [...this.#serving] }),
      ),
    );
    if (results.length > 0 && results.every((result) => result.status === "rejected")) {
      throw results[0].reason ?? new Error("service registration failed");
    }
    return [...this.#serving];
  }

  /** 服务发现：合并多条 Relay 的结果并去重（每条按 limit 截断）。 */
  async lookupService(appId, { limit = 10 } = {}) {
    const size = Number.isInteger(limit) && limit > 0 ? limit : 10;
    const entries = this.#pool.openEntries();
    if (entries.length === 0) return [];

    const results = await Promise.allSettled(
      entries.map((entry) =>
        lookupService({ transport: entry.transport, appId, limit: size }),
      ),
    );
    const userIds = new Set();
    let rejected = 0;
    for (const result of results) {
      if (result.status === "rejected") {
        rejected++;
        continue;
      }
      for (const id of result.value || []) {
        if (typeof id === "string" && id) userIds.add(id);
      }
    }
    if (rejected === results.length && results.length > 0) {
      throw results[0].reason ?? new Error("service lookup failed");
    }
    return [...userIds].slice(0, size);
  }

  /* -------------------------------- RTC -------------------------------- */

  requestRtc(peerId) {
    const entry = this.#sessions.get(peerId);
    if (!entry || this.#closed) return false;
    return this.#rtc.request(peerId);
  }

  #handleLeaderMessage(message) {
    // 来自 leader 标签页（经 client 转发）的 RTC 消息。
    const peerId = message.peerId;
    if (message.type === "rtc-frame") {
      this.#rtc.handleFrame(peerId, toBytes(message.frame));
      return;
    }
    if (message.type === "rtc-signal") {
      const entry = this.#sessions.get(peerId);
      if (!entry) return;
      const json = new TextEncoder().encode(JSON.stringify(message.signal));
      const payload = new Uint8Array(json.byteLength + 1);
      payload[0] = CONTROL;
      payload.set(json, 1);
      entry.session.send(payload).catch((err) => {
        console.warn("[PeerCore] send signal failed:", err);
      });
      return;
    }
    if (message.type === "rtc-state") {
      if (message.state === "connected") {
        this.#rtc.attach(peerId, (frame) => {
          this.#leaderPort?.postMessage({ type: "rtc-frame", peerId, frame });
        });
      } else {
        this.#rtc.detach(peerId);
      }
    }
  }

  /* ---------------------------- 公钥查询 ---------------------------- */

  async #resolvePublicKey(peerId) {
    const entries = this.#pool.openEntries();
    if (entries.length === 0) {
      throw new Error("public key lookup requires a connected relay");
    }
    let lastError = null;
    for (const entry of entries) {
      try {
        const publicKey = await lookupPublicKey({
          transport: entry.transport,
          userId: peerId,
        });
        const pinned = await this.#pins.getItem(peerId);
        if (pinned && pinned !== publicKey) {
          throw new Error(`public key for ${peerId} changed`);
        }
        if (!pinned) await this.#pins.setItem(peerId, publicKey);
        return publicKey;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error("public key lookup failed");
  }

  /* -------------------------------- 生命周期 ------------------------------- */

  #shutdown(reason = "closed") {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearAppTransfers();
    if (this.#emptyTimer) {
      clearTimeout(this.#emptyTimer);
      this.#emptyTimer = null;
    }
    for (const entry of [...this.#sessions.values()]) {
      this.#broadcast({ type: "peer-close", peerId: entry.peerId, reason });
      entry.session.close(reason);
    }
    this.#sessions.clear();
    this.#rtc.close();
    this.#pool.close();
    this.#broadcast({ type: "hub-close", reason });
    for (const port of this.#ports) {
      try {
        port.close?.();
      } catch {
        // ignore
      }
    }
    this.#ports.clear();
    this.#leaderPort = null;
  }

  close(reason = "closed") {
    this.#shutdown(reason);
  }
}
