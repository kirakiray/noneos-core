/**
 * PeerCore：账号级连接核心（运行在 SharedWorker，或无 SharedWorker 环境的页面内）
 *
 * 职责（合并了旧版的 PeerHub / PeerRuntime / RelayNode / RtcNode）：
 * - 持有账号身份与 TOFU 公钥 pin
 * - 管理多条 Relay 连接（认证、mux、RTT 探测、指数退避重连、服务声明重注册）
 * - 每个远端 peer 一个 PeerSession + 一个 SecureLink（5.1 关键变化：
 *   会话不再按 Relay 分裂，同一 peer 的 seq 空间全局唯一；多条 Relay /
 *   RTC 只是会话的候选链路，failover = 切换主链路 + 原 seq 重发）
 * - RTC 升级协调：信令走会话加密控制通道，真正的 RTCPeerConnection 在
 *   leader 标签页的 RtcLeader 里
 * - Store 协议的应答方（账号内唯一，避免旧版多标签页重复应答）
 * - 通过 MessagePort 与各标签页 RPC / 广播
 */
import { Emitter } from "./emitter.js";
import { toBytes } from "./bytes.js";
import { RelayMux } from "./mux.js";
import { WebSocketTransport } from "./transport.js";
import { PeerSession } from "./session.js";
import { SecureLink } from "./secure-link.js";
import { authenticateTransport } from "./auth.js";
import { lookupPublicKey } from "./public-keys.js";
import { registerServices, lookupService } from "./services.js";
import { PeerCard } from "./card.js";
import { ensureIdentity, identityFromKeys, saveIdentity } from "./identity.js";
import { normalizeAccount } from "./accounts.js";
import { getStorage } from "../storage/main.js";
import { StoreResponder } from "./store-wire.js";

const APP = 0;
const CONTROL = 1;
const CARD = 2;
const VIA_RTC = 1;

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30000;
const PROBE_INTERVAL = 15000;
const PROBE_TIMEOUT = 2000;
const EMPTY_GRACE_MS = 500;
const MAX_HELLO_HISTORY = 8;
const PROBE_APP_ID = "__noneos_probe__";

/** 运行在 Core 内的 RTC 代理链路：把帧通过 MessagePort 转给 leader 标签页。 */
class RtcProxyLink {
  #peerId;
  #sendFrame;
  #onClose;
  #frameHandler = null;
  #closeHandler = null;
  #state = "open";

  constructor({ peerId, sendFrame, onClose }) {
    this.#peerId = peerId;
    this.#sendFrame = sendFrame;
    this.#onClose = onClose;
  }

  get peerId() {
    return this.#peerId;
  }

  get state() {
    return this.#state;
  }

  onFrame(handler) {
    this.#frameHandler = handler;
    return () => {
      if (this.#frameHandler === handler) this.#frameHandler = null;
    };
  }

  onClose(handler) {
    this.#closeHandler = handler;
    return () => {
      if (this.#closeHandler === handler) this.#closeHandler = null;
    };
  }

  send(frame) {
    if (this.#state !== "open") throw new Error("rtc proxy link is closed");
    this.#sendFrame(frame);
    return Promise.resolve();
  }

  close() {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#frameHandler = null;
    this.#closeHandler?.();
    this.#onClose?.();
  }

  receive(frame) {
    if (this.#state === "open") this.#frameHandler?.(frame);
  }
}

export class PeerCore {
  #account;
  #identity = null;
  #identityPromise = null;
  #ports = new Set();
  #leaderPort = null;
  #relays = new Map();
  #sessions = new Map();
  #serving = new Set();
  #pins;
  #helloHistory = new Map();
  #responder = null;
  #probeTimer = null;
  #stats = new Map();
  #emptyTimer = null;
  #closed = false;
  #createTransport;
  #storage;

  constructor({ account = "default", createTransport = null, storage = null, pins = null } = {}) {
    this.#account = normalizeAccount(account);
    this.#createTransport = createTransport;
    this.#storage = storage;
    // TOFU 公钥 pin；测试可注入内存实现。
    this.#pins = pins ?? getStorage("nos-peer-pins");
  }

  get account() {
    return this.#account;
  }

  get userId() {
    return this.#identity?.userId ?? null;
  }

  get card() {
    return this.#identity?.card?.toJSON?.() ?? null;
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
    port.onmessage = null;
    if (this.#leaderPort === port) {
      // 通知旧 leader 释放 RTCPeerConnection，再把角色交给下一个端口。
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
    // 新 leader 需要为已声明 RTC 的 peer 重建 PC（旧 leader 的 PC 已随
    // leader-lost 释放）。
    for (const entry of this.#sessions.values()) {
      if (entry.rtcRequested) this.#requestRtc(entry.peerId);
    }
  }

  /* --------------------------------- RPC --------------------------------- */

  async #handlePortMessage(port, message) {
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
      case "request-rtc":
        return this.requestRtc(message.peerId);
      case "relay-disconnect":
        return this.disconnectRelay(message.url);
      case "relay-reconnect":
        return this.reconnectRelay(message.url);
      case "relay-stats":
        return this.relayStats();
      case "probe-now":
        return this.probeNow();
      case "state":
        return this.snapshot();
      default:
        throw new Error(`unknown core message type: ${message.type}`);
    }
  }

  /** 首次连接：绑定账号身份，建立第一条 Relay，注册端口。 */
  async #connect(port, { url, account, identity } = {}) {
    const requestedAccount = normalizeAccount(account ?? this.#account);
    if (requestedAccount !== this.#account) {
      throw new Error(`this core is bound to account "${this.#account}"`);
    }
    await this.#ensureIdentity(identity);
    if (url) await this.ensureRelay(url);
    this.addPort(port);
    return this.snapshot();
  }

  async #ensureIdentity(identity) {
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
      object.card = PeerCard.from(identity?.card ?? object.card).bindIdentity(object);
      if (!(await PeerCard.verify(object.card))) {
        await object.card.sign(object);
      }
      this.#identity = object;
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
      relays: [...this.#relays.values()].map((entry) => ({
        url: entry.url,
        state: entry.state,
      })),
    };
  }

  /* ------------------------------ Relay 管理 ------------------------------ */

  normalizeRelayUrl(url) {
    const base = globalThis.self?.location?.href
      ?? globalThis.location?.href
      ?? "http://localhost";
    return new URL(url, base).toString();
  }

  async ensureRelay(url) {
    if (!url) throw new Error("connect requires a relay url");
    const relayUrl = this.normalizeRelayUrl(url);
    const existing = this.#relays.get(relayUrl);
    // 并发请求共享同一次连接尝试。
    if (existing?.pending) return existing.pending;
    if (existing && existing.state === "open") return existing;
    if (this.#closed) throw new Error("PeerCore is closed");
    if (!this.#identity) await this.#ensureIdentity();

    const entry = {
      url: relayUrl,
      state: "connecting",
      transport: null,
      mux: null,
      attempts: existing?.attempts ?? 0,
      timer: null,
      pending: null,
      everOpened: false,
    };
    this.#relays.set(relayUrl, entry);

    const promise = (async () => {
      const transport = this.#createTransport
        ? this.#createTransport(relayUrl)
        : new WebSocketTransport(relayUrl);
      entry.transport = transport;
      transport.onClose(() => this.#handleRelayClose(entry));

      await transport.connect();
      await authenticateTransport({ transport, identity: this.#identity });
      entry.mux = new RelayMux({ transport, localId: this.#identity.userId });
      entry.mux.onLink((link) => this.#onMuxLink(entry, link));
      entry.state = "open";
      entry.attempts = 0;
      entry.everOpened = true;

      // 重连后重新声明 serve() 过的服务。
      if (this.#serving.size > 0) {
        registerServices({ transport, appIds: [...this.#serving] }).catch((err) => {
          console.warn("[PeerCore] re-register services failed:", err);
        });
      }
      this.#broadcast({ type: "state", state: "open", relay: relayUrl });
      this.#startProbeLoop();
      return entry;
    })();
    entry.pending = promise;
    promise.finally(() => {
      if (entry.pending === promise) entry.pending = null;
    });

    try {
      return await promise;
    } catch (err) {
      entry.state = "closed";
      try {
        entry.transport?.close?.();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  #handleRelayClose(entry) {
    if (this.#closed) return;
    if (entry.state === "open") {
      entry.state = "closed";
      try {
        entry.transport?.close?.();
      } catch {
        // ignore
      }

      // 该 Relay 上的候选链路全部失效；主链路在它上面时会话要切换或关闭。
      for (const sessionEntry of this.#sessions.values()) {
        const link = sessionEntry.links.get(entry.url);
        if (!link) continue;
        sessionEntry.links.delete(entry.url);
        sessionEntry.secure.removeLink(link);
        if (sessionEntry.secure.primary === link) {
          const next = this.#pickPrimary(sessionEntry);
          if (next) sessionEntry.secure.setPrimary(next);
          else sessionEntry.session.close("relay closed");
        }
      }
      this.#broadcast({ type: "state", state: "reconnecting", relay: entry.url });
    }
    // 只有成功连过的 Relay 才自动重连；从未连上的（如地址错误）保持关闭。
    if (entry.everOpened) this.#scheduleReconnect(entry);
  }

  #scheduleReconnect(entry) {
    if (this.#closed || entry.timer || !entry.everOpened) return;
    if (this.#relays.get(entry.url) !== entry) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** entry.attempts, RECONNECT_MAX_MS);
    entry.attempts += 1;
    const timer = setTimeout(() => {
      entry.timer = null;
      if (this.#closed) return;
      if (this.#relays.get(entry.url) !== entry) return;
      this.ensureRelay(entry.url).catch(() => this.#scheduleReconnect(entry));
    }, delay);
    timer.unref?.();
    entry.timer = timer;
  }

  async disconnectRelay(url) {
    const relayUrl = this.normalizeRelayUrl(url);
    const entry = this.#relays.get(relayUrl);
    if (!entry) return false;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.#relays.delete(relayUrl);
    for (const sessionEntry of this.#sessions.values()) {
      const link = sessionEntry.links.get(relayUrl);
      if (!link) continue;
      sessionEntry.links.delete(relayUrl);
      sessionEntry.secure.removeLink(link);
      if (sessionEntry.secure.primary === link) {
        const next = this.#pickPrimary(sessionEntry);
        if (next) sessionEntry.secure.setPrimary(next);
        else sessionEntry.session.close("relay disconnected");
      }
    }
    try {
      entry.mux?.close("disconnected");
      entry.transport?.close?.();
    } catch {
      // ignore
    }
    this.#broadcast({ type: "state", state: "closed", relay: relayUrl });
    return true;
  }

  async reconnectRelay(url) {
    await this.disconnectRelay(url);
    const relayUrl = this.normalizeRelayUrl(url);
    const entry = this.#relays.get(relayUrl);
    if (entry) entry.attempts = 0;
    await this.ensureRelay(url);
    return this.snapshot();
  }

  #openRelayEntries() {
    return [...this.#relays.values()].filter((entry) => entry.state === "open");
  }

  /* ------------------------------ 会话管理 ------------------------------ */

  #onMuxLink(relayEntry, link) {
    const peerId = link.remoteId;
    let entry = this.#sessions.get(peerId);
    if (!entry) {
      entry = this.#createSession(peerId, link, relayEntry.url);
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
      rtcRequested: false,
      rtcPending: false,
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
    this.requestRtc(peerId);
    return entry;
  }

  #handleSessionClose(entry, reason) {
    if (this.#sessions.get(entry.peerId) !== entry) return;
    this.#sessions.delete(entry.peerId);
    if (entry.rtcProxy) {
      const proxy = entry.rtcProxy;
      entry.rtcProxy = null;
      proxy.close();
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
    for (const relayEntry of this.#openRelayEntries()) {
      if (entry.links.has(relayEntry.url)) continue;
      const link = relayEntry.mux.link(entry.peerId);
      entry.links.set(relayEntry.url, link);
      entry.secure.addLink(link);
    }
  }

  /** 主链路选择：RTC 代理 > 有 RTT 统计的最快 Relay > 任意候选。 */
  #pickPrimary(entry) {
    if (entry.rtcProxy && entry.rtcProxy.state === "open") return entry.rtcProxy;
    const relayEntries = this.#openRelayEntries()
      .filter((relayEntry) => entry.links.has(relayEntry.url));
    relayEntries.sort((a, b) => this.#score(a) - this.#score(b));
    for (const relayEntry of relayEntries) {
      const link = entry.links.get(relayEntry.url);
      if (link && link.state === "open") return link;
    }
    return null;
  }

  #score(relayEntry) {
    const stats = this.#stats.get(relayEntry.url);
    if (!stats || stats.samples === 0) return Number.POSITIVE_INFINITY;
    return stats.rtt * (1 + stats.failureRate * 4);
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
    const result = await entry.session.send(payload, {
      via: via === "relay"
        ? (frame) => entry.secure.sendThrough(this.#relayLinkFor(entry), frame)
        : null,
    });

    // 成功发送后为该 peer 申请一次 RTC 升级（由 leader 标签页实际建连）。
    if (via !== "relay") this.requestRtc(peerId);
    return result;
  }

  #createSessionOnDemand(peerId) {
    const relayEntries = this.#openRelayEntries().sort(
      (a, b) => this.#score(a) - this.#score(b),
    );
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

  async #onSessionMessage(entry, payload) {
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
      seq: null,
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

  /* ----------------------------- 卡片与服务 ----------------------------- */

  async setCard(card) {
    if (!this.#identity) await this.#ensureIdentity();
    this.#identity.card = PeerCard.from(card);
    try {
      await saveIdentity(this.#identity, this.#account);
    } catch (err) {
      console.warn("[PeerCore] persist card failed:", err);
    }
    for (const peerId of this.#sessions.keys()) {
      this.#sendCard(peerId).catch((err) => {
        if (!this.#closed) console.warn("[PeerCore] send card failed:", err);
      });
    }
    return this.#identity.card.toJSON();
  }

  async #sendCard(peerId) {
    const identity = this.#identity;
    if (!identity?.card) return;
    const entry = this.#sessions.get(peerId);
    if (!entry) return;
    const card = PeerCard.from(identity.card).bindIdentity(identity);
    if (!(await PeerCard.verify(card))) {
      await card.sign(identity);
    }
    identity.card = card;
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
      this.#openRelayEntries().map((entry) =>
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
    const entries = this.#openRelayEntries();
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
    entry.rtcRequested = true;
    return this.#requestRtc(peerId);
  }

  #requestRtc(peerId) {
    if (!this.#leaderPort || this.#closed) return false;
    const entry = this.#sessions.get(peerId);
    if (!entry || entry.rtcProxy || entry.rtcPending) return false;
    try {
      entry.rtcPending = true;
      this.#leaderPort.postMessage({ type: "rtc-open", peerId });
      return true;
    } catch {
      entry.rtcPending = false;
      return false;
    }
  }

  /** leader 报告 DataChannel 已就绪：把 RTC 代理挂为主链路。 */
  #attachRtc(peerId) {
    const entry = this.#sessions.get(peerId);
    if (!entry || entry.rtcProxy || this.#closed) return;
    const proxy = new RtcProxyLink({
      peerId,
      sendFrame: (frame) => {
        this.#leaderPort?.postMessage({ type: "rtc-frame", peerId, frame });
      },
      onClose: () => this.#detachRtc(peerId),
    });
    entry.rtcProxy = proxy;
    entry.secure.addLink(proxy);
    entry.secure.setPrimary(proxy);
    entry.rtcPending = false;
  }

  /** RTC 断开：撤掉代理链路，回落到 Relay。 */
  #detachRtc(peerId) {
    const entry = this.#sessions.get(peerId);
    if (!entry || !entry.rtcProxy) return;
    const proxy = entry.rtcProxy;
    entry.rtcProxy = null;
    entry.rtcPending = false;
    entry.secure.removeLink(proxy);
    const next = this.#pickPrimary(entry);
    if (next) entry.secure.setPrimary(next);
    if (proxy.state !== "closed") proxy.close();
  }

  #handleLeaderMessage(message) {
    // 来自 leader 标签页（经 client 转发）的 RTC 消息。
    const peerId = message.peerId;
    if (message.type === "rtc-frame") {
      this.#sessions.get(peerId)?.rtcProxy?.receive(toBytes(message.frame));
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
      if (message.state === "connected") this.#attachRtc(peerId);
      else this.#detachRtc(peerId);
    }
  }

  /* ---------------------------- 探测与公钥 ---------------------------- */

  async #resolvePublicKey(peerId) {
    const entries = this.#openRelayEntries();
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

  #startProbeLoop() {
    if (this.#probeTimer) return;
    this.#probeTimer = setInterval(() => {
      this.probeNow().catch(() => {});
    }, PROBE_INTERVAL);
    this.#probeTimer.unref?.();
  }

  async #probeEntry(entry) {
    const previous = this.#stats.get(entry.url) || {
      rtt: 0,
      samples: 0,
      failures: 0,
      attempts: 0,
      failureRate: 0,
    };
    const attempts = previous.attempts + 1;
    const started = Date.now();
    try {
      await Promise.race([
        lookupService({ transport: entry.transport, appId: PROBE_APP_ID }),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error("probe timeout")), PROBE_TIMEOUT).unref?.();
        }),
      ]);
      const measured = Date.now() - started;
      const rtt = previous.samples === 0 ? measured : previous.rtt * 0.7 + measured * 0.3;
      this.#stats.set(entry.url, {
        rtt,
        samples: previous.samples + 1,
        failures: previous.failures,
        attempts,
        failureRate: previous.failures / attempts,
      });
    } catch {
      this.#stats.set(entry.url, {
        ...previous,
        attempts,
        failures: previous.failures + 1,
        failureRate: (previous.failures + 1) / attempts,
      });
    }
  }

  async probeNow() {
    await Promise.allSettled(
      this.#openRelayEntries().map((entry) => this.#probeEntry(entry)),
    );
    return this.relayStats();
  }

  relayStats() {
    return this.#openRelayEntries().map((entry) => ({
      url: entry.url,
      state: entry.state,
      ...(this.#stats.get(entry.url) || {}),
    }));
  }

  /* -------------------------------- 生命周期 ------------------------------- */

  #shutdown(reason = "closed") {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#emptyTimer) {
      clearTimeout(this.#emptyTimer);
      this.#emptyTimer = null;
    }
    if (this.#probeTimer) {
      clearInterval(this.#probeTimer);
      this.#probeTimer = null;
    }
    for (const entry of [...this.#sessions.values()]) {
      this.#broadcast({ type: "peer-close", peerId: entry.peerId, reason });
      entry.session.close(reason);
    }
    this.#sessions.clear();
    for (const entry of this.#relays.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.mux?.close(reason);
      } catch {
        // ignore
      }
    }
    this.#relays.clear();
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
