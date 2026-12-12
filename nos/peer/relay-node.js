/**
 * RelayNode：一条 Relay 连接（客户端侧）
 *
 * 职责只有：
 * - 绑定一个本地身份/账号
 * - 连接一台 Relay（认证、mux、服务发现、Relay 数据）
 * - 把收到的消息/peer 状态/卡片/关闭事件交给 PeerRuntime
 *
 * 它不创建 Peer、不管理 RTC；Peer 归 PeerRuntime，RTC 由内部的 RtcNode 协调。
 */
import { Emitter } from "./emitter.js";
import { toBytes } from "./bytes.js";
import { PeerHubClient } from "./hub/client.js";
import { normalizeAccount, accountWorkerName } from "./accounts.js";

export class RelayNode {
  #hub;
  #owner;
  #runtime;
  #identity;
  #account;
  #id;
  #relay = null;
  #state = "idle";
  #manualClose = false;
  #emitter = new Emitter();

  /**
   * @param {object} owner PeerUser / PeerIdentity / { identity, account }
   * @param {object} [options]
   * @param {object} [options.hub] 注入 Hub 客户端（测试/高级）
   * @param {string} [options.relay] 默认 Relay 地址
   * @param {string} [options.name] SharedWorker 名称
   * @param {object} [options.hubOptions] 透传 PeerHubClient
   */
  constructor(owner, { hub, relay = null, name, hubOptions } = {}) {
    const identity = owner?.identity ?? (owner?.userId ? owner : null);
    if (!identity?.userId || typeof identity.privateKey !== "string") {
      throw new TypeError("RelayNode requires a PeerUser or PeerIdentity with a private key");
    }

    this.#owner = owner;
    this.#runtime = owner?.runtime ?? (typeof owner?.adopt === "function" ? owner : null);
    this.#identity = identity;
    this.#account = normalizeAccount(owner?.account ?? identity.account);
    this.#id = identity.userId;
    this.#relay = relay;

    this.#hub = hub || new PeerHubClient({
      name: name ?? accountWorkerName(this.#account),
      ...hubOptions,
    });
    if (!this.#hub || typeof this.#hub.send !== "function") {
      throw new TypeError("RelayNode requires a Hub-like client");
    }

    this.#hub.onMessage?.((payload, meta = {}) => {
      this.#emitter.emit("message", {
        payload,
        peerId: meta.peerId,
        seq: meta.seq,
        via: meta.via,
      });
    });
    this.#hub.onPeer?.((event = {}) => this.#emitter.emit("peer", event));
    this.#hub.onCard?.((event = {}) => this.#emitter.emit("card", event));
    this.#hub.onClose?.(() => {
      if (this.#state !== "closed") this.close("relay closed", { manual: false });
    });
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
    return this.#identity.card;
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

  on(type, handler) {
    if (!["message", "peer", "card", "state", "error", "close"].includes(type)) {
      throw new TypeError(`unsupported RelayNode event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  /** 连接（或重连）本节点对应的 Relay。 */
  async connect({ relay, url } = {}) {
    if (this.#state === "open") return this;
    if (this.#state === "closed") throw new Error("RelayNode is closed");

    const target = relay ?? url ?? this.#relay;
    this.#setState("connecting");
    try {
      await this.#hub.connect({
        url: target,
        account: this.#account,
        identity: this.#identity,
      });
      if (this.#hub.account) {
        this.#account = normalizeAccount(this.#hub.account);
      }
      if (this.#hub.userId && this.#hub.userId !== this.#identity.userId) {
        throw new Error(
          "SharedWorker identity mismatch; use a unique name for each RelayNode",
        );
      }
      if (this.#hub.card) this.#identity._setCard(this.#hub.card);
      this.#relay = target ?? null;
      this.#setState("open");
      // 绑定到 PeerUser/PeerRuntime 时自动纳入 runtime（Peer 归 runtime 管）
      this.#runtime?.adopt?.(this);
      return this;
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

  /**
   * 通过本节点发数据；RelayNode 的硬约束是"数据帧必须走 Relay"，
   * 即使该 peer 的会话已经被 PeerRuntime 升级为 RTC。
   */
  async send(peerId, data, { reliable = true } = {}) {
    if (this.#state !== "open") {
      throw new Error(`cannot send while RelayNode is "${this.#state}"`);
    }
    return this.#hub.send(peerId, toBytes(data), { reliable, relayOnly: true });
  }

  /**
   * @internal PeerRuntime 使用：走该节点当前会话的链路（可能是 Relay，也可能是 RTC）。
   * 业务不要直接调用。
   */
  async sendAuto(peerId, data, { reliable = true } = {}) {
    if (this.#state !== "open") {
      throw new Error(`cannot send while RelayNode is "${this.#state}"`);
    }
    return this.#hub.send(peerId, toBytes(data), { reliable });
  }

  async ping(peerId, options = {}) {
    if (this.#state !== "open") {
      throw new Error(`cannot ping while RelayNode is "${this.#state}"`);
    }
    return this.#hub.ping(peerId, options);
  }

  async updateCard(patch = {}) {
    if (this.#state !== "open") throw new Error("RelayNode is not connected");
    await this.#identity.updateCard(patch);
    const card = await this.#hub.setCard(this.#identity.card);
    return this.#identity._setCard(card);
  }

  async registerServices(appIds) {
    if (this.#state !== "open") throw new Error("RelayNode is not connected");
    return this.#hub.registerServices(appIds);
  }

  async lookupService(appId, options = {}) {
    if (this.#state !== "open") throw new Error("RelayNode is not connected");
    const userIds = await this.#hub.lookupService(appId, options);
    return Array.isArray(userIds) ? userIds : [];
  }

  /** 请求 PeerRuntime 为本节点上的 peer 升级 RTC（由 RtcNode 调用）。 */
  requestRtc(peerId) {
    if (this.#state !== "open") return Promise.resolve(false);
    if (typeof this.#hub.requestRtc !== "function") return Promise.resolve(false);
    return Promise.resolve(this.#hub.requestRtc(peerId));
  }

  /** 测量到本 Relay 的一次轻量 RTT。 */
  async probe({ timeout = 2000 } = {}) {
    if (this.#state !== "open") throw new Error("RelayNode is not connected");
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

  get manualClose() {
    return this.#manualClose;
  }

  async close(reason = "closed", { manual = true, reconnect = false } = {}) {
    if (this.#state === "closed") return;
    // reconnect=true：关闭当前连接，但允许 PeerRuntime 自动重建（用于强制重连/模拟意外断线）
    this.#manualClose = manual && !reconnect;
    this.#setState("closed", reason);
    this.#emitter.emit("close", { reason });
    await this.#hub.close?.();
  }

  #setState(next, reason) {
    if (this.#state === next) return;
    const previous = this.#state;
    this.#state = next;
    this.#emitter.emit("state", { state: next, previous, reason });
  }
}
