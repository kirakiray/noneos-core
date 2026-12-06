/**
 * PeerRuntime：身份级运行时
 *
 * 一个 identity 可以连接多个 Relay。PeerNode 只代表一条连接，
 * PeerRuntime 负责把服务、事件和远端 Peer 聚合到同一个身份下。
 */
import { Emitter } from "./emitter.js";
import { PeerIdentity } from "./peer-identity.js";
import { PeerNode } from "./node.js";
import { PeerDirectory } from "./directory.js";
import { DEFAULT_ACCOUNT, normalizeAccount } from "./accounts.js";

const resolveIdentity = async (identity) => {
  if (!identity) return PeerIdentity.ensure();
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
  #nodes = [];
  #emitter = new Emitter();
  #directory;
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
    if (this.#nodes.some((node) => node.state === "open")) return "open";
    if (this.#nodes.some((node) => node.state === "connecting")) return "connecting";
    if (this.#nodes.length > 0) return "closed";
    return "idle";
  }

  get nodes() {
    return [...this.#nodes];
  }

  get services() {
    this.#directory ??= new PeerDirectory(this);
    return this.#directory;
  }

  /**
   * 新建一条 Relay 连接。identity 固定为运行时身份。
   * @param {string|object} options relay 地址或 PeerNode.connect 参数
   */
  async connect(options = {}) {
    if (this.#closed) throw new Error("PeerRuntime is closed");
    const config = typeof options === "string" ? { relay: options } : options;
    const index = this.#nextConnection++;
    const factory = config.factory ?? PeerNode.connect;
    const node = await factory({
      ...config,
      identity: this.#identity,
      account: this.#account,
      name: config.name ?? `noneos-peer-${this.#account}-${index}`,
    });
    this.#attach(node);
    this.#nodes.push(node);
    this.#specs.set(node, config);
    node.on("close", () => this.#handleNodeClose(node));
    this.#probeNode(node);
    this.#startProbeLoop();
    return node;
  }

  on(type, handler) {
    if (!["peer", "message", "card", "state", "error", "close"].includes(type)) {
      throw new TypeError(`unsupported PeerRuntime event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  peer(peerId) {
    const nodes = this.#nodes
      .filter((node) => node.state === "open")
      .sort((a, b) => this.#score(a) - this.#score(b));
    const existing = nodes
      .flatMap((node) => node.peers)
      .filter((peer) => peer.id === peerId);
    const open = existing.find((peer) => peer.state === "open");
    if (open) return open;
    const reusable = existing.find((peer) => peer.state !== "closed");
    if (reusable) return reusable;
    const node = nodes.find(
      (item) => !item.peers.some((peer) => peer.id === peerId),
    );
    if (node) return node.peer(peerId);
    if (nodes[0]) return nodes[0].peer(peerId);
    throw new Error("PeerRuntime has no open connection");
  }

  async disconnect(relay) {
    const node = this.#nodes.find((item) => item.relay === relay);
    if (!node) return false;
    this.#cancelReconnect(node);
    this.#specs.delete(node);
    this.#nodes = this.#nodes.filter((item) => item !== node);
    await node.close("disconnected");
    return true;
  }

  async reconnect(relay, overrides = {}) {
    const node = this.#nodes.find((item) => item.relay === relay);
    const config = { ...(this.#specs.get(node) || { relay }), ...overrides };
    if (node) {
      this.#cancelReconnect(node);
      this.#specs.delete(node);
      this.#nodes = this.#nodes.filter((item) => item !== node);
      await node.close("reconnecting");
    }
    return this.connect(config);
  }

  peers(peerId) {
    return this.#nodes
      .filter((node) => node.state === "open")
      .flatMap((node) => node.peers)
      .filter((peer) => peer.id === peerId && peer.state !== "closed");
  }

  get relayStats() {
    return this.#nodes.map((node) => ({
      node,
      ...(this.#stats.get(node) || {}),
    }));
  }

  async probeNow() {
    await Promise.allSettled(this.#nodes.map((node) => this.#probeNode(node)));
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
    const nodes = this.#nodes.filter((node) => node.state === "open");
    for (const node of nodes) await node.updateCard({});
    return this.#identity.card;
  }

  async close(reason = "closed") {
    this.#closed = true;
    await this.services.closeAll().catch(() => {});
    clearInterval(this.#probeTimer);
    this.#probeTimer = null;
    for (const node of this.#nodes) this.#cancelReconnect(node);
    await Promise.all(this.#nodes.map((node) => node.close(reason)));
    this.#nodes = [];
    this.#specs.clear();
    this.#emitter.emit("close", { reason });
  }

  #cancelReconnect(node) {
    const timer = this.#reconnectTimers.get(node);
    if (timer) clearTimeout(timer);
    this.#reconnectTimers.delete(node);
    this.#reconnectAttempts.delete(node);
  }

  #handleNodeClose(node) {
    if (this.#closed) return;
    const spec = this.#specs.get(node);
    if (!spec || spec.autoReconnect === false || spec.hub) return;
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
    const index = this.#nodes.indexOf(oldNode);
    if (index < 0) return;
    const factory = spec.factory ?? PeerNode.connect;
    const next = await factory({
      ...spec,
      identity: this.#identity,
      account: this.#account,
      name: `${spec.name ?? `noneos-peer-${this.#account}`}-r${this.#reconnectAttempts.get(oldNode) || 1}`,
    });
    this.#attach(next);
    this.#nodes[index] = next;
    this.#specs.delete(oldNode);
    this.#specs.set(next, spec);
    next.on("close", () => this.#handleNodeClose(next));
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
    const nodes = this.#nodes.filter((node) => node.state === "open");
    if (nodes.length === 0) throw new Error("PeerRuntime has no open connection");
    return nodes;
  }

  #attach(node) {
    for (const type of ["peer", "message", "card", "state", "error", "close"]) {
      node.on(type, (payload) => this.#emitter.emit(type, payload));
    }
  }
}
