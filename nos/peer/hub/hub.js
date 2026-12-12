/**
 * PeerHub（Stage 2）
 *
 * 运行在 SharedWorker 中：持有 PeerSession、把消息广播到所有标签页。
 * 标签页只通过 MessagePort 发 RPC，不直接接触 Relay/PeerSession。
 *
 * 端口协议：
 *   tab -> hub: { type: "send", id, peerId, data, reliable }
 *   hub -> tab: { type: "sent", id, result } | { type: "send-error", id, message }
 *   hub -> tab: { type: "message", peerId, seq, payload }
 *   hub -> tab: { type: "peer-open", peerId } | { type: "peer-close", peerId, reason }
 *   hub -> tab: { type: "card", peerId, card }
 *   tab -> hub: { type: "set-card", id, card }
 */
import { PeerSession } from "../session.js";
import { toBytes } from "../bytes.js";
import { RtcProxyLink } from "./rtc-proxy-link.js";
import { lookupService, registerServices } from "../services.js";
import { PeerCard } from "../card.js";
import { normalizeAccount } from "../accounts.js";
import { SecureLink } from "../links/secure-link.js";

const APP = 0;
const CONTROL = 1;
const CARD = 2;

export class PeerHub {
  #mux;
  #sessionOptions;
  #sessions = new Map();
  #ports = new Set();
  #leaderPort = null;
  #rtcLinks = new Map();
  #rtcRequested = new Set();
  #rtcWanted = new Set();
  #secureLinks = new Map();
  #relayListeners = new Map();
  #resolvePublicKey = null;
  #identity = null;
  #account;
  #transport = null;
  #unbindLink;
  #unbindTransportClose;
  #onEmpty = null;
  #closed = false;

  constructor({
    mux,
    transport = null,
    identity = null,
    account = "default",
    resolvePublicKey = null,
    onEmpty = null,
    sessionOptions = {},
  } = {}) {
    if (!mux) throw new TypeError("PeerHub requires a mux");
    if (!identity?.userId || typeof identity.sign !== "function") {
      throw new TypeError("PeerHub requires an identity with a private key");
    }
    if (typeof resolvePublicKey !== "function") {
      throw new TypeError("PeerHub requires resolvePublicKey");
    }
    this.#mux = mux;
    this.#transport = transport;
    this.#identity = identity;
    this.#account = normalizeAccount(account);
    if (this.#identity) {
      this.#identity.card = PeerCard.from(this.#identity.card);
    }
    this.#resolvePublicKey = resolvePublicKey;
    this.#onEmpty = typeof onEmpty === "function" ? onEmpty : null;
    this.#sessionOptions = sessionOptions;
    this.#unbindLink = mux.onLink((link) => this.#ensureSession(link.remoteId, link));
    this.#unbindTransportClose = transport?.onClose?.(() => {
      this.notifyTransportClose("transport closed");
    });
  }

  get mux() {
    return this.#mux;
  }

  registerServices(appIds) {
    if (!this.#transport) throw new Error("PeerHub has no transport");
    return registerServices({ transport: this.#transport, appIds });
  }

  lookupService(appId, options = {}) {
    if (!this.#transport) throw new Error("PeerHub has no transport");
    return lookupService({ transport: this.#transport, appId, ...options });
  }

  async setCard(card) {
    if (!this.#identity) throw new Error("PeerHub has no identity");
    this.#identity.card = PeerCard.from(card);
    try {
      const { saveIdentity } = await import("../identity-store.js");
      await saveIdentity(this.#identity, this.#account);
    } catch (err) {
      console.warn("[PeerHub] persist card failed:", err);
    }
    for (const peerId of this.#sessions.keys()) {
      this.#sendCard(peerId).catch((err) => {
        if (!this.#closed) console.warn("[PeerHub] send card failed:", err);
      });
    }
    return this.#identity.card.toJSON();
  }

  get sessionCount() {
    return this.#sessions.size;
  }

  get card() {
    return this.#identity?.card?.toJSON?.() ?? this.#identity?.card ?? null;
  }

  get portCount() {
    return this.#ports.size;
  }

  registerPort(port) {
    if (!port || typeof port.postMessage !== "function") {
      throw new TypeError("registerPort requires a MessagePort-like object");
    }
    this.#ports.add(port);
    port.onmessage = (event) => this.#handlePortMessage(port, event.data);
    port.start?.();
    if (!this.#leaderPort) this.#setLeader(port);
    return () => this.unregisterPort(port);
  }

  unregisterPort(port) {
    if (!this.#ports.has(port)) return;
    this.#ports.delete(port);
    port.onmessage = null;
    if (this.#leaderPort === port) {
      this.#leaderPort = null;
      for (const peerId of [...this.#rtcLinks.keys()]) this.#switchToRelay(peerId);
      const next = this.#ports.values().next().value ?? null;
      if (next) this.#setLeader(next);
    }
    if (this.#ports.size === 0) {
      queueMicrotask(() => {
        if (!this.#closed && this.#ports.size === 0) this.#onEmpty?.();
      });
    }
  }

  async ping(peerId, options = {}) {
    if (this.#closed) throw new Error("PeerHub is closed");
    const session = this.#ensureSession(peerId);
    const rtt = await session.ping(options);
    return {
      rtt,
      transport: this.#rtcLinks.has(peerId) ? "rtc" : "relay",
    };
  }

  async send(peerId, data, { reliable = true, relayOnly = false } = {}) {
    if (this.#closed) throw new Error("PeerHub is closed");
    const session = this.#ensureSession(peerId);
    const via = relayOnly ? "relay" : this.#rtcLinks.has(peerId) ? "rtc" : "relay";
    const payload = this.#wrapApp(data, via);
    if (!relayOnly) return session.send(payload, { reliable });

    // RelayNode 的语义：这条发送必须经过 Relay，即使会话已升级到 RTC。
    const secure = this.#secureLinks.get(peerId);
    const relayLink = this.#mux.link(peerId);
    return session.send(payload, {
      reliable,
      via: (frame) => secure.sendThrough(relayLink, frame),
    });
  }

  /** RTC 激活时保留 Relay 监听，保证 Relay-only 帧仍能收到。 */
  #listenRelay(peerId, secure) {
    if (this.#relayListeners.has(peerId)) return;
    const relayLink = this.#mux.link(peerId);
    const unbind = relayLink.onFrame((frame) => secure.receive(frame));
    this.#relayListeners.set(peerId, unbind);
  }

  #stopRelayListener(peerId) {
    const unbind = this.#relayListeners.get(peerId);
    if (!unbind) return;
    this.#relayListeners.delete(peerId);
    try {
      unbind();
    } catch {
      // 链路可能已经关闭
    }
  }

  notifyTransportClose(reason = "transport closed") {
    // session.close() 会走 #handleSessionClose：删除会话、关闭 RTC 代理并广播 peer-close。
    for (const session of [...this.#sessions.values()]) session.close(reason);
    this.#sessions.clear();
    this.#secureLinks.clear();
    for (const peerId of [...this.#relayListeners.keys()]) this.#stopRelayListener(peerId);
    for (const port of this.#ports) {
      try {
        port.postMessage({ type: "hub-close", reason });
      } catch {
        // port may already be gone
      }
    }
  }

  close(reason = "hub closed") {
    if (this.#closed) return;
    this.#closed = true;
    this.#unbindLink?.();
    this.#unbindTransportClose?.();
    for (const [peerId, session] of this.#sessions) {
      this.#broadcast({ type: "peer-close", peerId, reason });
      session.close(reason);
    }
    this.#sessions.clear();
    for (const peerId of [...this.#relayListeners.keys()]) this.#stopRelayListener(peerId);
    for (const proxy of this.#rtcLinks.values()) proxy.close();
    this.#rtcLinks.clear();
    for (const secure of this.#secureLinks.values()) secure.close?.();
    this.#secureLinks.clear();
    for (const port of this.#ports) port.close?.();
    this.#ports.clear();
    this.#leaderPort = null;
    this.#mux.close(reason);
  }

  #ensureSession(peerId, link = this.#mux.link(peerId)) {
    let session = this.#sessions.get(peerId);
    if (session) return session;

    const secureLink = new SecureLink({
      link,
      identity: this.#identity,
      remoteId: peerId,
      resolvePublicKey: this.#resolvePublicKey,
    });
    this.#secureLinks.set(peerId, secureLink);

    session = new PeerSession({
      link: secureLink,
      ...this.#sessionOptions,
    });
    session.onMessage((payload, meta) => {
      this.#handleSessionMessage(peerId, payload, meta);
    });
    session.onClose(({ reason }) => {
      this.#handleSessionClose(peerId, session, reason);
    });
    session.start();
    this.#sessions.set(peerId, session);
    this.#broadcast({ type: "peer-open", peerId });
    this.#sendCard(peerId).catch((err) => {
      if (!this.#closed && this.#sessions.get(peerId) === session) {
        console.warn("[PeerHub] send card failed:", err);
      }
    });
    return session;
  }

  #handleSessionClose(peerId, session, reason) {
    if (this.#sessions.get(peerId) !== session) return;
    this.#sessions.delete(peerId);
    this.#secureLinks.delete(peerId);
    this.#stopRelayListener(peerId);
    this.#rtcWanted.delete(peerId);
    this.#rtcRequested.delete(peerId);

    const proxy = this.#rtcLinks.get(peerId);
    if (proxy) {
      this.#rtcLinks.delete(peerId);
      try {
        proxy.close();
      } catch {
        // 代理可能已经关闭
      }
      try {
        this.#leaderPort?.postMessage({ type: "rtc-close", peerId });
      } catch {
        // leader 端口可能已销毁
      }
    }

    // 会话关闭（心跳超时/链路关闭）要让上层知道，并允许下一次 send 重建。
    if (!this.#closed) {
      this.#broadcast({ type: "peer-close", peerId, reason });
    }
  }

  #wrapApp(data, via = "relay") {
    const payload = toBytes(data);
    const out = new Uint8Array(payload.byteLength + 2);
    out[0] = APP;
    out[1] = via === "rtc" ? 1 : 0;
    out.set(payload, 2);
    return out;
  }

  async #sendFramed(peerId, type, value) {
    const session = this.#ensureSession(peerId);
    const json = new TextEncoder().encode(JSON.stringify(value));
    const payload = new Uint8Array(json.byteLength + 1);
    payload[0] = type;
    payload.set(json, 1);
    return session.send(payload);
  }

  async #sendControl(peerId, signal) {
    return this.#sendFramed(peerId, CONTROL, signal);
  }

  async #sendCard(peerId) {
    const identity = this.#identity;
    if (!identity?.card) return;
    const card = PeerCard.from(identity.card).bindIdentity(identity);
    if (typeof identity.sign === "function" && !(await PeerCard.verify(card))) {
      await card.sign(identity);
    }
    identity.card = card;
    return this.#sendFramed(peerId, CARD, card.toJSON());
  }

  #setLeader(port) {
    this.#leaderPort = port;
    port.postMessage({ type: "leader" });
    this.#rtcRequested.clear();
    for (const peerId of this.#rtcWanted) this.#requestRtc(peerId);
  }

  /**
   * 由 PeerRuntime 的 RtcNode 调用：只对明确想要的 peer 尝试 RTC，
   * 避免每条 Relay 都自动建一条 PC。
   */
  requestRtc(peerId) {
    if (!peerId || this.#closed) return false;
    this.#rtcWanted.add(peerId);
    return this.#requestRtc(peerId);
  }

  #requestRtc(peerId) {
    if (!this.#leaderPort || this.#rtcLinks.has(peerId) || this.#rtcRequested.has(peerId)) return false;
    this.#rtcRequested.add(peerId);
    this.#leaderPort.postMessage({ type: "rtc-open", peerId });
    return true;
  }

  #switchToRtc(peerId) {
    if (!this.#leaderPort) return;
    const session = this.#sessions.get(peerId);
    if (!session) return;
    if (this.#rtcLinks.has(peerId)) return;
    const proxy = new RtcProxyLink({
      peerId,
      sendFrame: (frame) => {
        this.#leaderPort?.postMessage({ type: "rtc-frame", peerId, frame });
      },
      onClose: () => {
        this.#rtcLinks.delete(peerId);
      },
    });
    this.#rtcLinks.set(peerId, proxy);
    const secure = this.#secureLinks.get(peerId);
    if (secure) {
      secure.replaceLink(proxy);
      // RTC 激活后仍保留 Relay 监听，RelayNode 的强制 Relay 帧才能被收到。
      this.#listenRelay(peerId, secure);
    }
    this.#leaderPort.postMessage({ type: "rtc-enabled", peerId });
  }

  #switchToRelay(peerId) {
    // RTC 失败/关闭后允许后续重新尝试，不能永久记住 rtcRequested。
    this.#rtcRequested.delete(peerId);
    const proxy = this.#rtcLinks.get(peerId);
    if (!proxy) return;
    this.#rtcLinks.delete(peerId);
    this.#stopRelayListener(peerId);
    this.#secureLinks.get(peerId)?.replaceLink(this.#mux.link(peerId));
    this.#leaderPort?.postMessage({ type: "rtc-close", peerId });
  }

  async #handleSessionMessage(peerId, payload, meta) {
    // SecureLink 已经在链路层完成整帧解密与认证，这里拿到的是明文帧。
    const decoded = payload;
    if (decoded[0] === CONTROL) {
      if (!this.#leaderPort) return;
      try {
        const signal = JSON.parse(new TextDecoder().decode(decoded.subarray(1)));
        this.#leaderPort.postMessage({ type: "rtc-signal", peerId, signal });
      } catch (err) {
        console.warn("[PeerHub] invalid control message:", err);
      }
      return;
    }
    if (decoded[0] === CARD) {
      try {
        const card = PeerCard.from(
          JSON.parse(new TextDecoder().decode(decoded.subarray(1))),
        );
        // userId 必须与已认证 peerId 一致，且与 publicKey、签名互相吻合。
        if (card.userId !== peerId || !(await PeerCard.verify(card))) {
          console.warn("[PeerHub] rejected invalid card from", peerId);
          return;
        }
        this.#broadcast({ type: "card", peerId, card: card.toJSON() });
      } catch (err) {
        console.warn("[PeerHub] invalid card message:", err);
      }
      return;
    }
    this.#broadcast({
      type: "message",
      peerId,
      seq: meta.seq,
      via: decoded[1] === 1 ? "rtc" : "relay",
      payload: decoded.subarray(2),
    });
  }

  #broadcast(message) {
    for (const port of this.#ports) {
      try {
        port.postMessage(message);
      } catch (err) {
        console.error("[PeerHub] postMessage failed:", err);
      }
    }
  }

  #handlePortMessage(port, message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "disconnect") {
      this.unregisterPort(port);
      return;
    }
    if (message.type === "rtc-signal") {
      this.#sendControl(message.peerId, message.signal).catch((err) => {
        console.warn("[PeerHub] send signal failed:", err);
      });
      return;
    }
    if (message.type === "rtc-frame") {
      this.#rtcLinks.get(message.peerId)?.receive(toBytes(message.frame));
      return;
    }
    if (message.type === "rtc-request") {
      this.requestRtc(message.peerId);
      return;
    }
    if (message.type === "rtc-state") {
      if (message.state === "connected") this.#switchToRtc(message.peerId);
      else this.#switchToRelay(message.peerId);
      return;
    }
    if (message.type === "services-register") {
      this.registerServices(message.appIds)
        .then((result) => port.postMessage({ type: "response", id: message.id, result }))
        .catch((err) =>
          port.postMessage({
            type: "response",
            id: message.id,
            error: err?.message || String(err),
          }),
        );
      return;
    }

    if (message.type === "services-lookup") {
      this.lookupService(message.appId)
        .then((result) => port.postMessage({ type: "response", id: message.id, result }))
        .catch((err) =>
          port.postMessage({
            type: "response",
            id: message.id,
            error: err?.message || String(err),
          }),
        );
      return;
    }

    if (message.type === "ping") {
      this.ping(message.peerId, { timeout: message.timeout })
        .then((result) => {
          port.postMessage({ type: "response", id: message.id, result });
        })
        .catch((err) => {
          port.postMessage({
            type: "response",
            id: message.id,
            error: err?.message || String(err),
          });
        });
      return;
    }

    if (message.type === "set-card") {
      this.setCard(message.card)
        .then((result) => {
          port.postMessage({ type: "response", id: message.id, result });
        })
        .catch((err) => {
          port.postMessage({
            type: "response",
            id: message.id,
            error: err?.message || String(err),
          });
        });
      return;
    }

    if (message.type === "send") {
      this.send(message.peerId, message.data, {
        reliable: message.reliable !== false,
        relayOnly: message.relayOnly === true,
      })
        .then((result) => {
          port.postMessage({ type: "sent", id: message.id, result });
        })
        .catch((err) => {
          port.postMessage({
            type: "send-error",
            id: message.id,
            message: err?.message || String(err),
          });
        });
    }
  }
}
