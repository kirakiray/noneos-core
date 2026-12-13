/**
 * PeerUser：本地用户聚合根
 *
 * 负责把 PeerIdentity（密钥/账号/卡片）与运行时的数据、缓存、连接聚合在一起。
 * 业务层优先使用 PeerUser；PeerIdentity 只作为加密身份。
 */
import { PeerIdentity } from "./peer-identity.js";
import { PeerRuntime } from "./runtime.js";

class UserStore {
  #user;

  constructor(user) {
    this.#user = user;
  }

  /**
   * 打开 appId 的 Store/Service，每个 appId 复用同一个 PeerService。
   * 只创建应用服务，不建立网络连接；底层连接由 PeerUser 共享。
   */
  open(appId) {
    return this.#user.services.open(appId);
  }
}

export class PeerUser {
  #identity;
  #runtime;
  #store;

  constructor(identity) {
    if (!(identity instanceof PeerIdentity)) {
      throw new TypeError("PeerUser requires a PeerIdentity");
    }
    this.#identity = identity;
    this.#runtime = new PeerRuntime(identity);
    this.#store = new UserStore(this);
  }

  /**
   * 加载/创建指定账号的本地用户。
   * account 必填：同一 origin 下不显式指定会容易让多个功能共用身份槽。
   */
  static async ensure(account) {
    if (typeof account !== "string" || !account.trim()) {
      throw new TypeError("PeerUser.ensure requires an account name");
    }
    return new PeerUser(await PeerIdentity.ensure(account));
  }

  static fromIdentity(identity) {
    return new PeerUser(identity);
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

  get card() {
    return this.#identity.card;
  }

  get state() {
    return this.#runtime.state;
  }

  get nodes() {
    return this.#runtime.nodes;
  }

  get relayNodes() {
    return this.#runtime.relayNodes;
  }

  get runtime() {
    return this.#runtime;
  }

  get services() {
    return this.#runtime.services;
  }

  get store() {
    return this.#store;
  }

  connect(options = {}) {
    return this.#runtime.connect(options);
  }

  disconnect(relay) {
    return this.#runtime.disconnect(relay);
  }

  reconnect(relay, overrides = {}) {
    return this.#runtime.reconnect(relay, overrides);
  }

  get relayStats() {
    return this.#runtime.relayStats;
  }

  probeNow() {
    return this.#runtime.probeNow();
  }

  peer(peerId) {
    return this.#runtime.peer(peerId);
  }

  send(peerId, data, options) {
    return this.peer(peerId).send(data, options);
  }

  on(type, handler) {
    return this.#runtime.on(type, handler);
  }

  async updateCard(patch = {}) {
    return this.#runtime.updateCard(patch);
  }

  close(reason = "closed") {
    return this.#runtime.close(reason);
  }
}
