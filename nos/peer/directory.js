/**
 * PeerDirectory：appId 服务发现
 *
 * 把底层 userIds 数组映射成 Peer 对象，业务不再自己 filter / 拼 peerId。
 */
export class PeerDirectory {
  #node;
  #serving = new Set();
  #services = new Map();

  constructor(node) {
    if (!node) throw new TypeError("PeerDirectory requires a PeerRuntime");
    this.#node = node;
  }

  get serving() {
    return [...this.#serving];
  }

  /**
   * 向 Relay 声明当前节点提供哪些服务，让其他用户能通过 find() 发现。
   * 这不是“用户注册”，只表示这个 userId 当前在线提供 appId。
   * @param {string|string[]} appIds
   */
  async serve(appIds) {
    const list = (Array.isArray(appIds) ? appIds : [appIds]).filter(Boolean);
    if (list.length === 0) throw new TypeError("serve requires at least one appId");
    // Relay 的 service-register 是整体替换：必须每次发送累积后的全集，
    // 否则第二次 serve() 会把前一个 appId 从在线声明里顶掉。
    const next = new Set(this.#serving);
    for (const appId of list) next.add(appId);
    await this.#node.registerServices([...next]);
    this.#serving = next;
    return this;
  }

  /**
   * 查询 appId 下的在线用户，排除自己，返回 Peer 实例。
   * 默认最多返回 10 个，避免广场类页面一次拉取过多用户。
   * @param {string} appId
   * @param {{ limit?: number }} [options]
   */
  async find(appId, { limit = 10 } = {}) {
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("find requires an appId");
    }
    const size = Number.isInteger(limit) && limit > 0 ? limit : 10;
    const userIds = await this.#node.lookupService(appId, { limit: size });
    return (userIds || [])
      .filter((id) => typeof id === "string" && id && id !== this.#node.id)
      .slice(0, size)
      .map((id) => this.#node.peer(id));
  }

  /** 只返回 userId，便于调试或接入旧逻辑。 */
  async lookup(appId, options = {}) {
    return this.#node.lookupService(appId, options);
  }

  /**
   * 打开一个应用服务命名空间，提供 store 等能力。
   * 不会自动声明服务；提供者需要调用 serve()。
   */
  _remove(appId) {
    this.#services.delete(appId);
  }

  async closeAll() {
    const services = [...this.#services.values()];
    this.#services.clear();
    for (const service of services) service.close();
  }

  async open(appId, options = {}) {
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("open requires an appId");
    }
    let service = this.#services.get(appId);
    if (!service) {
      const { PeerService } = await import("./store.js");
      service = new PeerService(this.#node, appId, options);
      this.#services.set(appId, service);
    }
    return service;
  }
}
