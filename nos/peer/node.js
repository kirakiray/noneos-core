/**
 * PeerNode：本地用户聚合根
 *
 * 一个 PeerNode 表示“我”：
 * - 持有 PeerIdentity
 * - 持有一条 Relay 连接（内部由 SharedWorker Hub 承担）
 * - 管理所有远端 Peer、服务发现与生命周期
 *
 * 业务层只跟 PeerNode / Peer 打交道，不直接接触 Hub、PeerSession、Link。
 */
import { Emitter } from "./emitter.js";
import { toBytes } from "./bytes.js";
import { PeerIdentity } from "./peer-identity.js";
import { Peer, PeerMessage, MessageReceipt } from "./peer.js";
import { PeerCard } from "./card.js";
import { PeerDirectory } from "./directory.js";
import { PeerHubClient } from "./hub/client.js";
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

export class PeerNode {
  #hub;
  #identity = null;
  #account;
  #id;
  #relay = null;
  #state = "idle";
  #peers = new Map();
  #emitter = new Emitter();
  #directory;

  constructor({ hub, identity, account, relay = null } = {}) {
    if (!hub || typeof hub.send !== "function") {
      throw new TypeError("PeerNode requires a Hub-like client");
    }
    this.#hub = hub;
    this.#identity = identity || null;
    this.#account = normalizeAccount(account);
    this.#relay = relay;
    this.#id = identity?.userId ?? hub.userId ?? null;

    this.#hub.onMessage?.((payload, meta = {}) => {
      this.#handleMessage(payload, meta);
    });
    this.#hub.onPeer?.((event = {}) => {
      this.#handlePeerState(event);
    });
    this.#hub.onCard?.((event = {}) => {
      this.#handleCard(event);
    });
    this.#hub.onClose?.(() => {
      if (this.#state !== "closed") this.close("relay closed");
    });
  }

  /**
   * 连接 Relay 并返回已就绪的节点。
   *
   * @param {object} options
   * @param {string} [options.relay] Relay WebSocket 地址（也接受 options.url）
   * @param {PeerIdentity|object} [options.identity] 省略时由 SharedWorker 加载/创建；传入时账号自动取 identity.account
   * @param {string} [options.account] 仅在不传 identity 时用于选择账号
   * @param {string} [options.name] SharedWorker 名称
   * @param {object} [options.hub] 注入已有 Hub 客户端（测试/高级用法）
   * @param {object} [options.hubOptions] 透传给 PeerHubClient
   */
  static async connect(options = {}) {
    const { relay, url, identity, account, name, hub, hubOptions } = options;
    const target = relay ?? url;
    if (!hub && !target) {
      throw new TypeError("PeerNode.connect requires a relay url");
    }

    const peerIdentity = identity ? await resolveIdentity(identity) : null;
    const requestedAccount = account === undefined ? null : normalizeAccount(account);
    if (peerIdentity && requestedAccount && requestedAccount !== peerIdentity.account) {
      throw new Error(
        `account "${requestedAccount}" does not match identity account "${peerIdentity.account}"`,
      );
    }
    const accountName =
      peerIdentity?.account ?? requestedAccount ?? DEFAULT_ACCOUNT;
    const client =
      hub ||
      new PeerHubClient({
        name: name ?? `noneos-peer-${accountName}`,
        ...hubOptions,
      });
    const node = new PeerNode({
      hub: client,
      identity: peerIdentity,
      account: accountName,
      relay: target ?? null,
    });
    await node.#open(target);
    return node;
  }

  get id() {
    return this.#id;
  }

  get userId() {
    return this.#id;
  }

  get identity() {
    return this.#identity;
  }

  get card() {
    return this.#identity?.card ?? null;
  }

  get account() {
    return this.#account;
  }

  get relay() {
    return this.#relay;
  }

  get state() {
    return this.#state;
  }

  get peers() {
    return [...this.#peers.values()];
  }

  get services() {
    this.#directory ??= new PeerDirectory(this);
    return this.#directory;
  }

  on(type, handler) {
    if (!["peer", "message", "card", "state", "error", "close"].includes(type)) {
      throw new TypeError(`unsupported PeerNode event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  /** 同一个 userId 永远返回同一个 Peer 实例。 */
  peer(peerId) {
    if (typeof peerId !== "string" || !peerId) {
      throw new TypeError("peerId must be a non-empty string");
    }
    if (peerId === this.#id) {
      throw new Error("cannot create a Peer for the local identity");
    }
    if (this.#state === "closed") {
      throw new Error("PeerNode is closed");
    }
    let peer = this.#peers.get(peerId);
    if (!peer) {
      peer = new Peer(this, peerId);
      this.#peers.set(peerId, peer);
      this.#emitter.emit("peer", peer);
    }
    return peer;
  }

  /**
   * 向远端发送数据。
   * @returns {Promise<MessageReceipt>}
   */
  ping(peerId, options = {}) {
    if (this.#state !== "open") {
      return Promise.reject(new Error(`cannot ping while PeerNode is "${this.#state}"`));
    }
    return this.#hub.ping(peerId, options);
  }

  async send(peerId, data, { reliable = true } = {}) {
    if (this.#state !== "open") {
      throw new Error(`cannot send while PeerNode is "${this.#state}"`);
    }
    const peer = this.peer(peerId);
    const payload = toBytes(data);
    try {
      const result = await this.#hub.send(peerId, payload, { reliable });
      peer._markOpen();
      return new MessageReceipt({
        to: peerId,
        seq: result?.seq ?? null,
        acked: result?.acked ?? Boolean(reliable),
        attempts: result?.attempts ?? 1,
      });
    } catch (err) {
      this.#emitter.emit("error", { peer, error: err });
      throw err;
    }
  }

  async updateCard(patch = {}) {
    if (!this.#identity) throw new Error("PeerNode is not connected");
    await this.#identity.updateCard(patch);
    const card = await this.#hub.setCard(this.#identity.card);
    return this.#identity._setCard(card);
  }

  async registerServices(appIds) {
    if (this.#state !== "open") {
      throw new Error("PeerNode is not connected");
    }
    return this.#hub.registerServices(appIds);
  }

  async lookupService(appId, options = {}) {
    if (this.#state !== "open") {
      throw new Error("PeerNode is not connected");
    }
    const userIds = await this.#hub.lookupService(appId, options);
    return Array.isArray(userIds) ? userIds : [];
  }

  /** 测量到当前 Relay 的一次轻量 RTT，用于 PeerRuntime 路径评分。 */
  async probe({ timeout = 2000 } = {}) {
    if (this.#state !== "open") {
      throw new Error("PeerNode is not connected");
    }
    const started = Date.now();
    let timer;
    try {
      await Promise.race([
        this.lookupService("__noneos_probe__"),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("probe timeout")), timeout);
        }),
      ]);
      return Date.now() - started;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(reason = "closed") {
    if (this.#state === "closed") return;
    this.#setState("closed", reason);
    for (const peer of this.#peers.values()) peer._close(reason);
    this.#emitter.emit("close", { reason });
    await this.#hub.close?.();
  }

  async #open(relay) {
    this.#setState("connecting");
    try {
      if (typeof this.#hub.connect === "function") {
        await this.#hub.connect({
          url: relay,
          account: this.#account,
          identity: this.#identity || undefined,
        });
      }
      if (this.#hub.account) this.#account = normalizeAccount(this.#hub.account);
      if (this.#identity && this.#hub.card) {
        this.#identity._setCard(this.#hub.card);
      }

      if (this.#identity) {
        if (this.#hub.userId && this.#hub.userId !== this.#identity.userId) {
          throw new Error(
            "SharedWorker identity mismatch; pass a unique name for multiple PeerNodes",
          );
        }
      } else {
        if (!this.#hub.userId || !this.#hub.publicKey) {
          throw new Error("PeerNode could not resolve the local identity");
        }
        this.#identity = PeerIdentity.fromPublic(
          {
            userId: this.#hub.userId,
            publicKey: this.#hub.publicKey,
            card: this.#hub.card,
          },
          this.#account,
        );
      }

      this.#id = this.#identity.userId;
      this.#setState("open");
    } catch (err) {
      this.#setState("closed", err.message);
      try {
        await this.#hub.close?.();
      } catch {
        // 保留原始连接错误
      }
      throw err;
    }
  }

  #handleMessage(payload, meta) {
    // Hub 在 connected 之后才注册端口；connecting 阶段不应有业务消息。
    if (this.#state !== "open") return;
    const from = meta.peerId;
    if (typeof from !== "string" || !from || from === this.#id) return;

    const message = new PeerMessage({
      from,
      to: this.#id,
      data: payload,
      seq: meta.seq ?? null,
    });
    this.peer(from)._receive(message);
    this.#emitter.emit("message", message);
  }

  #handleCard({ peerId, card } = {}) {
    if (this.#state !== "open") return;
    if (typeof peerId !== "string" || !peerId) return;
    const peer = this.peer(peerId);
    peer._setCard(card);
    this.#emitter.emit("card", { peer, card: peer.card });
  }

  #handlePeerState({ peerId, state, reason } = {}) {
    if (typeof peerId !== "string" || !peerId) return;
    const peer = this.#peers.get(peerId);
    if (!peer) return;
    if (state === "open") peer._markOpen();
    else if (state === "closed") peer._close(reason || "closed");
  }

  #setState(next, reason) {
    if (this.#state === next) return;
    const previous = this.#state;
    this.#state = next;
    this.#emitter.emit("state", { state: next, previous, reason });
  }
}
