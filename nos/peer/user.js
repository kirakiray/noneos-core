/**
 * PeerUser：本地用户聚合根（业务推荐入口）
 *
 * 把 PeerIdentity（密钥/账号/签名）与 PeerProfile（公开卡片）、
 * 运行时的数据、服务聚合在一起。
 * 连接管理、选路、failover、重连、Store 应答都在账号级 PeerCore（Worker）里，
 * 本类只做面向业务的封装与事件分发。
 *
 * 与旧版的差异（5.1）：
 * - connect 只接受 relay 地址（字符串或 { relay }）；Worker 名恒为
 *   noneos-peer-${account}，不再有 per-connect 的 name/hubOptions。
 * - relayStats 由 getter 变为异步方法（统计在 Worker 内维护）。
 */
import { Emitter } from "./emitter.js";
import { normalizeAccount } from "./accounts.js";
import { PeerIdentity } from "./identity/identity.js";
import { PeerProfile } from "./profile.js";
import { PeerClient } from "./client.js";
import { Peer, PeerMessage, MessageReceipt } from "./peer.js";
import { PeerService } from "./store/store-wire.js";

const EVENTS = new Set(["message", "card", "state", "peer", "close"]);

export class PeerUser {
  #identity;
  #profile;
  #client;
  #peers = new Map();
  #services = new Map();
  #emitter = new Emitter();
  #unsubscribers = [];
  #servicesFacade;

  constructor(identity, {
    client,
    rtcConfig,
    forceLocal,
    name,
    profile = null,
    card = null,
  } = {}) {
    if (!(identity instanceof PeerIdentity)) {
      throw new TypeError("PeerUser requires a PeerIdentity");
    }
    this.#identity = identity;
    this.#profile = profile ?? PeerProfile.fromIdentity(identity, {
      card,
      account: identity.account,
    });
    if (this.#profile.identity.userId !== identity.userId) {
      throw new TypeError("PeerUser profile identity does not match");
    }
    this.#client = client ?? new PeerClient({
      account: identity.account,
      rtcConfig,
      forceLocal,
      name,
    });

    this.#servicesFacade = {
      serve: (appIds) => this._serve(appIds),
      find: (appId, options) => this._find(appId, options),
      lookup: (appId, options) => this.#client.lookupService(appId, options),
      open: (appId, options) => this._openService(appId, options), // 兼容别名，主路径是 user.openApp
      _remove: (appId) => this.#services.delete(appId),
      closeAll: () => {
        const services = [...this.#services.values()];
        this.#services.clear();
        for (const service of services) service.close();
      },
    };

    this.#unsubscribers = [
      this.#client.on("message", (event) => {
        const peer = this.peer(event.peerId);
        const message = new PeerMessage({
          from: event.peerId,
          to: this.id,
          data: event.payload,
          seq: event.seq ?? null,
          via: event.via,
        });
        peer._receive(message);
        this.#emitter.emit("message", message);
      }),
      this.#client.on("app-message", (event) => {
        const service = this.#services.get(event.appId);
        service?._receiveAppMessage?.(event);
      }),
      this.#client.on("app-transfer", (event) => {
        const service = this.#services.get(event.appId);
        service?._receiveAppTransfer?.(event);
      }),
      this.#client.on("card", ({ peerId, card }) => {
        const peer = this.peer(peerId);
        peer._setCard(card);
        this.#emitter.emit("card", { peer, card: peer.card });
      }),
      this.#client.on("peer", ({ peerId, state, reason }) => {
        const peer = this.#peers.get(peerId);
        if (state === "open") peer?._markOpen();
        else peer?._close(reason || "closed");
        this.#emitter.emit("peer", { peer, state, reason });
      }),
      this.#client.on("state", (event) => this.#emitter.emit("state", event)),
      this.#client.on("close", (event) => this.#emitter.emit("close", event)),
    ];
  }

  /**
   * 加载/创建指定账号的本地用户。
   * account 必填：同一 origin 下不显式指定会容易让多个功能共用身份槽。
   */
  /**
   * @param {string} account 账号名（必填）
   * @param {{ client?: PeerClient, rtcConfig?: object, forceLocal?: boolean, name?: string, storage?: object }} [options]
   *   rtcConfig：替换/追加 STUN、配置 TURN（默认 Google + Cloudflare STUN）
   *   forceLocal：无 SharedWorker 环境的强制页面内模式（测试用）
   *   storage：注入 PeerProfile 的存储后端（测试用）
   */
  static async ensure(account, options = {}) {
    if (typeof account !== "string" || !account.trim()) {
      throw new TypeError("PeerUser.ensure requires an account name");
    }
    const identity = await PeerIdentity.ensure(account);
    const profile = options.profile ?? await PeerProfile.load(identity, {
      account,
      storage: options.storage,
    });
    return new PeerUser(identity, { ...options, profile });
  }

  static fromIdentity(identity, options = {}) {
    return new PeerUser(identity, options);
  }

  get identity() {
    return this.#identity;
  }

  get id() {
    return this.#identity.id;
  }

  get userId() {
    return this.#identity.id;
  }

  get account() {
    return this.#identity.account;
  }

  get profile() {
    return this.#profile;
  }

  get card() {
    return this.#profile.card;
  }

  /** 连接状态聚合：idle / connecting / open / reconnecting / closed。 */
  get state() {
    return this.#client.state;
  }

  get client() {
    return this.#client;
  }

  on(type, handler) {
    if (!EVENTS.has(type)) {
      throw new TypeError(`unsupported PeerUser event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  /**
   * 连接一条 Relay（可多次调用连接多条）。
   * @param {string|{relay?: string, url?: string, rtc?: boolean}} options
   *   rtc: false 关闭自动 RTC 升级（账号级，首次 connect 取值生效）；
   *   关闭后仍可用 requestRtc(peerId) 按 peer 手动开启。
   */
  async connect(options = {}) {
    const config = typeof options === "string" ? { relay: options } : options ?? {};
    const relay = config.relay ?? config.url ?? null;
    if (relay) {
      await this.#client.connect({
        url: relay,
        identity: this.#identity,
        card: this.#profile.card.toJSON(),
        account: this.account,
        rtc: config.rtc,
      });
    }
    return this;
  }

  /** 按 peer 手动申请 RTC 升级（rtc: false 时也可用）。 */
  requestRtc(peerId) {
    return this.#client.requestRtc(peerId);
  }

  /** 模拟意外断开（Core 指数退避自动重连）。测试与诊断用。 */
  dropRelay(relay) {
    return this.#client.dropRelay(relay);
  }

  /** 同一个 userId 永远返回同一个 Peer 实例（与具体 Relay 无关）。 */
  peer(peerId) {
    if (typeof peerId !== "string" || !peerId) {
      throw new TypeError("peerId must be a non-empty string");
    }
    if (peerId === this.id) {
      throw new Error("cannot create a Peer for the local identity");
    }
    let peer = this.#peers.get(peerId);
    if (!peer) {
      peer = new Peer(this, peerId);
      this.#peers.set(peerId, peer);
      this.#emitter.emit("peer", peer);
    }
    return peer;
  }

  send(peerId, data, options = {}) {
    return this.peer(peerId).send(data, options);
  }

  async ping(peerId, options = {}) {
    return this.#client.ping(peerId, options);
  }

  /** 向所有已连接的 Relay 声明服务（Core 累积并在重连后自动重注册）。 */
  async _serve(appIds) {
    const list = (Array.isArray(appIds) ? appIds : [appIds]).filter(Boolean);
    if (list.length === 0) throw new TypeError("serve requires at least one appId");
    await this.#client.registerServices(list);
    return this;
  }

  /** 服务发现：合并多条 Relay 并去重，返回在线提供者 Peer 列表。 */
  async _find(appId, { limit = 10 } = {}) {
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("find requires an appId");
    }
    const size = Number.isInteger(limit) && limit > 0 ? limit : 10;
    const userIds = await this.#client.lookupService(appId, { limit: size });
    return (userIds || [])
      .filter((id) => typeof id === "string" && id && id !== this.id)
      .slice(0, size)
      .map((id) => this.peer(id));
  }

  /** @internal PeerService 打开/关闭应用时订阅/退订应用帧。 */
  _subscribeApp(appId) {
    return this.#client.subscribeApp?.(appId);
  }

  _unsubscribeApp(appId) {
    return this.#client.unsubscribeApp?.(appId);
  }

  _openService(appId, options = {}) {
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("open requires an appId");
    }
    let service = this.#services.get(appId);
    if (!service) {
      service = new PeerService(this, appId, options);
      this.#services.set(appId, service);
    }
    return service;
  }

  get services() {
    return this.#servicesFacade;
  }

  /**
   * 打开一个应用数据空间（推荐入口）。
   *
   * appId 是应用命名空间：`serve()` 声明"我提供这个应用的数据"，
   * `find()` 找其他提供者，`store` 是数据读写入口。
   * 每个 appId 只创建一个 PeerService；不建立额外连接。
   *
   * @param {string} appId
   * @param {{ storage?: object }} [options] 注入存储后端（测试用）
   * @returns PeerService
   */
  openApp(appId, options = {}) {
    return this._openService(appId, options);
  }

  /** openApp 的简写形式。 */
  app(appId, options = {}) {
    return this._openService(appId, options);
  }

  /**
   * @deprecated 改用 `user.openApp(appId)`——"store" 一词两用（打开应用
   * 命名空间 vs 数据层）是命名混乱的来源；此别名保留兼容。
   */
  get store() {
    const user = this;
    return {
      open(appId, options) {
        return user._openService(appId, options);
      },
    };
  }

  async updateCard(patch = {}) {
    const card = await this.#profile.update(patch);
    // 未连接时不发 RPC：连接时会把当前卡片整体交给 Core。
    if (this.#client.connected) {
      await this.#client.setCard(card.toJSON());
    }
    return card;
  }

  /** Relay 延迟/失败率统计（异步；统计在 Worker 内维护）。 */
  relayStats() {
    return this.#client.relayStats();
  }

  probeNow() {
    return this.#client.probeNow();
  }

  disconnect(relay) {
    return this.#client.disconnectRelay(relay);
  }

  reconnect(relay) {
    return this.#client.reconnectRelay(relay);
  }

  /** @internal Peer.send 使用 */
  _sendToClient(peerId, data, options = {}) {
    return this.#client.send(peerId, data, options).then((result) => new MessageReceipt({
      to: peerId,
      seq: result?.seq ?? null,
      acked: result?.acked ?? Boolean(options.reliable ?? true),
      attempts: result?.attempts ?? 1,
    }));
  }

  close(reason = "closed") {
    for (const unsubscribe of this.#unsubscribers) unsubscribe?.();
    this.#unsubscribers = [];
    this.#servicesFacade.closeAll();
    for (const peer of this.#peers.values()) peer._close(reason);
    this.#peers.clear();
    this.#client.close();
  }
}
