/**
 * PeerRuntime：身份级运行时
 *
 * 一个 identity 可以连接多个 Relay。它负责：
 * - 创建/管理多条 RelayNode
 * - 远端 Peer 句柄（每个 peer 一个，跨 Relay 复用）
 * - 选路（按 Relay RTT/失败率）、断线重连、健康探测
 * - 服务发现聚合
 * - 内部 RtcNode 协调（每个 peer 只向一条 Relay 请求 RTC）
 */
import { Emitter } from "./emitter.js";
import { PeerIdentity } from "./peer-identity.js";
import { RelayNode } from "./relay-node.js";
import { Peer, PeerMessage, MessageReceipt } from "./peer.js";
import { PeerDirectory } from "./directory.js";
import { RtcNode } from "./rtc/node.js";
import { DEFAULT_ACCOUNT, normalizeAccount } from "./accounts.js";

const resolveIdentity = async (identity) => {
  if (!identity) throw new TypeError("PeerRuntime requires an identity");
  if (identity instanceof PeerIdentity) return identity;
  if (typeof identity.sign === "function") return new PeerIdentity(identity);
  return PeerIdentity.fromKeys({
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
  });
};

export class PeerRuntime {
  #identity;
  #account;
  #relayNodes = [];
  #peers = new Map();
  #peerRelay = new Map();
  #emitter = new Emitter();
  #directory;
  #rtc;
  #nextConnection = 1;
  #probeInterval;
  #probeTimer;
  #stats = new Map();
  #specs = new Map();
  #reconnectTimers = new Map();
  #reconnectAttempts = new Map();
  #closed = false;

  constructor(identity, { probeInterval = 15000 } = {}) {
    if (!identity) throw new TypeError("PeerRuntime requires an identity");
    this.#identity = identity;
    this.#account = normalizeAccount(identity.account ?? DEFAULT_ACCOUNT);
    this.#probeInterval = probeInterval;
    this.#rtc = new RtcNode(this);
  }

  static async create(identity, options = {}) {
    return new PeerRuntime(await resolveIdentity(identity), options);
  }

  get id() {
    return this.#identity.userId;
  }

  get userId() {
    return this.#identity.userId;
  }

  get identity() {
    return this.#identity;
  }

  get account() {
    return this.#account;
  }

  get card() {
    return this.#identity.card;
  }

  get state() {
    if (this.#reconnectTimers.size > 0) return "reconnecting";
    if (this.#relayNodes.some((node) => node.state === "open")) return "open";
    if (this.#relayNodes.some((node) => node.state === "connecting")) return "connecting";
    if (this.#relayNodes.length > 0) return "closed";
    return "idle";
  }

  /** 所有 RelayNode（也提供 relayNodes 别名）。 */
  get nodes() {
    return [...this.#relayNodes];
  }

  get relayNodes() {
    return [...this.#relayNodes];
  }

  /** 内部 RTC 协调器（高级/测试用，不是业务 API）。 */
  get rtc() {
    return this.#rtc;
  }

  get services() {
    this.#directory ??= new PeerDirectory(this);
    return this.#directory;
  }

  on(type, handler) {
    if (!["peer", "message", "card", "state", "error", "close"].includes(type)) {
      throw new TypeError(`unsupported PeerRuntime event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  /**
   * 新建一条 Relay 连接。
   * @param {string|object} options relay 地址或配置
   */
  async connect(options = {}) {
    if (this.#closed) throw new Error("PeerRuntime is closed");
    const config = typeof options === "string" ? { relay: options } : options;
    const index = this.#nextConnection++;
    const relay = config.relay ?? config.url ?? null;

    const node = new RelayNode(
      { identity: this.#identity, account: this.#account },
      {
        hub: config.hub,
        relay,
        name: config.name ?? `noneos-peer-${this.#account}-${index}`,
        hubOptions: config.hubOptions,
      },
    );
    await node.connect({ relay });
    this.adopt(node);
    // 保留调用方的配置（尤其是注入的 hub / autoReconnect），供重连复用
    this.#specs.set(node, { ...config, relay: node.relay });
    return node;
  }

  /**
   * 把一个 RelayNode 纳入本 runtime（new RelayNode(me) 会自动调用）。
   * 之后 me.nodes / me.peer / updateCard / close 都能管到它。
   */
  adopt(node) {
    if (this.#closed) throw new Error("PeerRuntime is closed");
    if (!node || typeof node.on !== "function") {
      throw new TypeError("adopt requires a RelayNode");
    }
    if (this.#relayNodes.includes(node)) return node;
    this.#attach(node);
    this.#relayNodes.push(node);
    this.#specs.set(node, { relay: node.relay, autoReconnect: true });
    this.#probeNode(node);
    this.#startProbeLoop();
    return node;
  }

  /** 同一个 userId 永远返回同一个 Peer 实例（与具体 Relay 无关）。 */
  peer(peerId) {
    if (typeof peerId !== "string" || !peerId) {
      throw new TypeError("peerId must be a non-empty string");
    }
    if (peerId === this.#identity.userId) {
      throw new Error("cannot create a Peer for the local identity");
    }
    if (this.#closed) throw new Error("PeerRuntime is closed");

    let peer = this.#peers.get(peerId);
    if (!peer) {
      peer = new Peer(this, peerId);
      this.#peers.set(peerId, peer);
      this.#emitter.emit("peer", peer);
    }
    return peer;
  }

  /** 某个 peer 最近使用的 RelayNode（可能为 null）。 */
  relayFor(peerId) {
    const node = this.#peerRelay.get(peerId);
    return node && node.state === "open" ? node : null;
  }

  /** 供 Store 重试逻辑兼容：runtime 里一个远端只对应一个 Peer。 */
  peers(peerId) {
    const peer = this.#peers.get(peerId);
    return peer ? [peer] : [];
  }

  async send(peerId, data, { reliable = true } = {}) {
    if (this.#closed) throw new Error("PeerRuntime is closed");
    const peer = this.peer(peerId);
    const first = this.relayFor(peerId) ?? this.#selectNode();
    if (!first) throw new Error("PeerRuntime has no open connection");

    const candidates = [first, ...this.#openNodes().filter((node) => node !== first)];
    let lastError = null;
    for (const node of candidates) {
      this.#peerRelay.set(peerId, node);
      this.#rtc.ensure(peerId, node);
      try {
        const result = await node.sendAuto(peerId, data, { reliable });
        peer._markOpen();
        return new MessageReceipt({
          to: peerId,
          seq: result?.seq ?? null,
          acked: result?.acked ?? Boolean(reliable),
          attempts: result?.attempts ?? 1,
        });
      } catch (err) {
        lastError = err;
      }
    }

    const error = lastError ?? new Error("PeerRuntime has no open connection");
    this.#emitter.emit("error", { peer, error });
    throw error;
  }

  async ping(peerId, options = {}) {
    if (this.#closed) throw new Error("PeerRuntime is closed");
    const node = this.relayFor(peerId) ?? this.#selectNode();
    if (!node) throw new Error("PeerRuntime has no open connection");
    this.#peerRelay.set(peerId, node);
    this.#rtc.ensure(peerId, node);
    return node.ping(peerId, options);
  }

  async disconnect(relay) {
    const node = this.#relayNodes.find((item) => item.relay === relay);
    if (!node) return false;
    this.#cancelReconnect(node);
    this.#specs.delete(node);
    this.#relayNodes = this.#relayNodes.filter((item) => item !== node);
    for (const [peerId, item] of this.#peerRelay) {
      if (item === node) this.#peerRelay.delete(peerId);
    }
    await node.close("disconnected");
    return true;
  }

  async reconnect(relay, overrides = {}) {
    const node = this.#relayNodes.find((item) => item.relay === relay);
    const config = { ...(this.#specs.get(node) || { relay }), ...overrides };
    if (node) {
      this.#cancelReconnect(node);
      this.#specs.delete(node);
      this.#relayNodes = this.#relayNodes.filter((item) => item !== node);
      await node.close("reconnecting");
    }
    return this.connect(config);
  }

  get relayStats() {
    return this.#relayNodes.map((node) => ({
      node,
      ...(this.#stats.get(node) || {}),
    }));
  }

  async probeNow() {
    await Promise.allSettled(this.#relayNodes.map((node) => this.#probeNode(node)));
    return this.relayStats;
  }

  async registerServices(appIds) {
    const nodes = this.#openNodes();
    const results = await Promise.allSettled(
      nodes.map((node) => node.registerServices(appIds)),
    );
    if (results.every((result) => result.status === "rejected")) {
      throw results[0].reason ?? new Error("service registration failed");
    }
    return this;
  }

  async lookupService(appId) {
    const nodes = this.#openNodes();
    const results = await Promise.allSettled(
      nodes.map((node) => node.lookupService(appId)),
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
    if (rejected === results.length) {
      throw results[0].reason ?? new Error("service lookup failed");
    }
    return [...userIds];
  }

  async updateCard(patch = {}) {
    await this.#identity.updateCard(patch);
    const nodes = this.#relayNodes.filter((node) => node.state === "open");
    for (const node of nodes) await node.updateCard({});
    return this.#identity.card;
  }

  async close(reason = "closed") {
    this.#closed = true;
    await this.services.closeAll().catch(() => {});
    clearInterval(this.#probeTimer);
    this.#probeTimer = null;
    for (const node of this.#relayNodes) this.#cancelReconnect(node);
    this.#rtc.close();
    for (const peer of this.#peers.values()) peer._close(reason);
    this.#peers.clear();
    this.#peerRelay.clear();
    await Promise.all(this.#relayNodes.map((node) => node.close(reason, { manual: false })));
    this.#relayNodes = [];
    this.#specs.clear();
    this.#emitter.emit("close", { reason });
  }

  #attach(node) {
    node.on("message", (event) => this.#handleMessage(node, event));
    node.on("peer", (event) => this.#handlePeerState(node, event));
    node.on("card", (event) => this.#handleCard(event));
    node.on("state", (event) => this.#emitter.emit("state", event));
    node.on("close", () => this.#handleNodeClose(node));
  }

  #handleMessage(node, { payload, peerId, seq } = {}) {
    if (this.#closed) return;
    if (typeof peerId !== "string" || !peerId || peerId === this.#identity.userId) return;

    const peer = this.peer(peerId);
    this.#peerRelay.set(peerId, node);
    this.#rtc.ensure(peerId, node);

    const message = new PeerMessage({
      from: peerId,
      to: this.#identity.userId,
      data: payload,
      seq: seq ?? null,
    });
    peer._receive(message);
    this.#emitter.emit("message", message);
  }

  #handleCard({ peerId, card } = {}) {
    if (this.#closed) return;
    if (typeof peerId !== "string" || !peerId) return;
    const peer = this.peer(peerId);
    peer._setCard(card);
    this.#emitter.emit("card", { peer, card: peer.card });
  }

  #handlePeerState(node, { peerId, state, reason } = {}) {
    if (typeof peerId !== "string" || !peerId) return;
    const peer = this.#peers.get(peerId);
    if (state === "open") {
      this.#peerRelay.set(peerId, node);
      this.#rtc.ensure(peerId, node);
      peer?._markOpen();
    } else if (state === "closed") {
      peer?._close(reason || "closed");
    }
  }

  #cancelReconnect(node) {
    const timer = this.#reconnectTimers.get(node);
    if (timer) clearTimeout(timer);
    this.#reconnectTimers.delete(node);
    this.#reconnectAttempts.delete(node);
  }

  #handleNodeClose(node) {
    if (this.#closed) return;
    for (const [peerId, relayNode] of this.#peerRelay) {
      if (relayNode === node) this.#peerRelay.delete(peerId);
    }

    const spec = this.#specs.get(node);
    if (node.manualClose || !spec || spec.autoReconnect === false) {
      this.#relayNodes = this.#relayNodes.filter((item) => item !== node);
      this.#specs.delete(node);
      return;
    }
    if (this.#reconnectTimers.has(node)) return;

    const attempts = this.#reconnectAttempts.get(node) || 0;
    const delay = Math.min(500 * 2 ** attempts, 30000);
    this.#reconnectAttempts.set(node, attempts + 1);
    this.#emitter.emit("state", {
      state: "reconnecting",
      relay: node.relay,
      attempt: attempts + 1,
      delay,
    });
    const timer = setTimeout(() => {
      this.#reconnectTimers.delete(node);
      if (this.#closed || this.#specs.get(node) !== spec) return;
      this.#replaceNode(node, spec).catch(() => this.#handleNodeClose(node));
    }, delay);
    timer.unref?.();
    this.#reconnectTimers.set(node, timer);
  }

  async #replaceNode(oldNode, spec) {
    const index = this.#relayNodes.indexOf(oldNode);
    if (index < 0) return;

    const relay = spec.relay ?? spec.url ?? oldNode.relay ?? null;
    const next = new RelayNode(
      { identity: this.#identity, account: this.#account },
      {
        hub: spec.hub,
        relay,
        name: `${spec.name ?? `noneos-peer-${this.#account}`}-r${this.#reconnectAttempts.get(oldNode) || 1}`,
        hubOptions: spec.hubOptions,
      },
    );
    this.#attach(next);
    await next.connect({ relay });

    this.#relayNodes[index] = next;
    this.#specs.delete(oldNode);
    this.#specs.set(next, spec);
    this.#reconnectAttempts.delete(oldNode);
    this.#probeNode(next);

    const serving = [...this.services.serving];
    if (serving.length) await next.registerServices(serving);
    this.#emitter.emit("state", { state: "open", relay: next.relay });
  }

  #score(node) {
    const stats = this.#stats.get(node);
    if (!stats || stats.samples === 0) return Number.POSITIVE_INFINITY;
    return stats.rtt * (1 + stats.failureRate * 4);
  }

  #selectNode() {
    return this.#openNodes().sort((a, b) => this.#score(a) - this.#score(b))[0] ?? null;
  }

  async #probeNode(node) {
    const previous = this.#stats.get(node) || {
      rtt: 0,
      samples: 0,
      failures: 0,
      attempts: 0,
      failureRate: 0,
    };
    const attempts = previous.attempts + 1;
    try {
      const measured = await node.probe();
      const rtt = previous.samples === 0
        ? measured
        : previous.rtt * 0.7 + measured * 0.3;
      this.#stats.set(node, {
        rtt,
        samples: previous.samples + 1,
        failures: previous.failures,
        attempts,
        failureRate: previous.failures / attempts,
      });
    } catch {
      this.#stats.set(node, {
        ...previous,
        attempts,
        failures: previous.failures + 1,
        failureRate: (previous.failures + 1) / attempts,
      });
    }
  }

  #startProbeLoop() {
    if (this.#probeTimer || !this.#probeInterval || typeof window === "undefined") {
      return;
    }
    this.#probeTimer = setInterval(() => {
      this.probeNow();
    }, this.#probeInterval);
    this.#probeTimer.unref?.();
  }

  #openNodes() {
    const nodes = this.#relayNodes.filter((node) => node.state === "open");
    if (nodes.length === 0) throw new Error("PeerRuntime has no open connection");
    return nodes;
  }
}
