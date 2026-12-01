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

  constructor(identity) {
    if (!identity) throw new TypeError("PeerRuntime requires an identity");
    this.#identity = identity;
    this.#account = normalizeAccount(identity.account ?? DEFAULT_ACCOUNT);
  }

  static async create(identity) {
    return new PeerRuntime(await resolveIdentity(identity));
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
    const config = typeof options === "string" ? { relay: options } : options;
    const index = this.#nextConnection++;
    const node = await PeerNode.connect({
      ...config,
      identity: this.#identity,
      account: this.#account,
      name: config.name ?? `noneos-peer-${this.#account}-${index}`,
    });
    this.#attach(node);
    this.#nodes.push(node);
    return node;
  }

  on(type, handler) {
    if (!["peer", "message", "card", "state", "error", "close"].includes(type)) {
      throw new TypeError(`unsupported PeerRuntime event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  peer(peerId) {
    const nodes = this.#nodes.filter((node) => node.state === "open");
    const existing = this.#nodes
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
    await Promise.all(this.#nodes.map((node) => node.close(reason)));
    this.#nodes = [];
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
