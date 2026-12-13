/**
 * RtcCoordinator：Core 内的 RTC 升级状态机（从 PeerCore 拆出）。
 *
 * 只管理"哪个 peer 挂着 RTC 代理链路"：
 * - request(peerId)：向 leader 端口申请建连（rtc-open），去重（pending/proxy）
 * - attach(peerId)：leader 报告 DataChannel 就绪 → 创建代理并回调宿主设为主链路
 * - detach(peerId)：代理失效/被替换 → 回调宿主回落 Relay
 * - detachAll()：leader 切换时整体撤离（旧 leader 的 PC 不可信，不等它的
 *   rtc-state——端口失效后那些消息根本到不了 Core）
 *
 * 真正的 RTCPeerConnection 在 leader 标签页的 RtcLeader 里。
 */
import { RtcProxyLink } from "./rtc-proxy-link.js";

export class RtcCoordinator {
  #getEntry;
  #onProxyPrimary;
  #onProxyGone;
  #hasLeader;
  #sendToLeader;
  #proxies = new Map();
  #pending = new Set();
  #requested = new Set();

  constructor({
    getEntry,
    onProxyPrimary,
    onProxyGone,
    hasLeader,
    sendToLeader,
  } = {}) {
    if (typeof getEntry !== "function") throw new TypeError("RtcCoordinator requires getEntry()");
    if (typeof onProxyPrimary !== "function") throw new TypeError("RtcCoordinator requires onProxyPrimary()");
    if (typeof onProxyGone !== "function") throw new TypeError("RtcCoordinator requires onProxyGone()");
    if (typeof hasLeader !== "function") throw new TypeError("RtcCoordinator requires hasLeader()");
    if (typeof sendToLeader !== "function") throw new TypeError("RtcCoordinator requires sendToLeader()");
    this.#getEntry = getEntry;
    this.#onProxyPrimary = onProxyPrimary;
    this.#onProxyGone = onProxyGone;
    this.#hasLeader = hasLeader;
    this.#sendToLeader = sendToLeader;
  }

  /** 是否有显式/自动申请过 RTC 的 peer（leader 切换后需要重建）。 */
  get requestedPeers() {
    return [...this.#requested];
  }

  hasProxy(peerId) {
    return Boolean(this.#proxies.get(peerId));
  }

  /**
   * 为 peer 申请 RTC。auto=true 来自会话建立/发送（受 rtcAuto 开关控制），
   * auto=false 是显式 requestRtc——无论开关如何都发送。
   */
  request(peerId, { auto = false } = {}) {
    const entry = this.#getEntry(peerId);
    if (!entry) return false;
    if (auto) this.#requested.add(peerId);
    return this.#sendOpen(peerId);
  }

  /** leader 变更后：为所有申请过 RTC 的 peer 重建。 */
  reRequestAll() {
    let count = 0;
    for (const peerId of this.#requested) {
      if (this.#sendOpen(peerId)) count += 1;
    }
    return count;
  }

  #sendOpen(peerId) {
    if (!this.#hasLeader()) return false;
    const entry = this.#getEntry(peerId);
    if (!entry || this.#proxies.has(peerId) || this.#pending.has(peerId)) return false;
    this.#pending.add(peerId);
    try {
      this.#sendToLeader({ type: "rtc-open", peerId });
      return true;
    } catch {
      this.#pending.delete(peerId);
      return false;
    }
  }

  /** leader 报告 DataChannel 就绪：挂代理并设为主链路。 */
  attach(peerId, sendFrame) {
    const entry = this.#getEntry(peerId);
    if (!entry || this.#proxies.has(peerId)) return false;
    const proxy = new RtcProxyLink({
      peerId,
      sendFrame,
      onClose: () => this.detach(peerId),
    });
    this.#proxies.set(peerId, proxy);
    this.#pending.delete(peerId);
    this.#onProxyPrimary(peerId, proxy);
    return true;
  }

  /** 代理失效/被替换：撤掉代理链路，回调宿主回落 Relay。 */
  detach(peerId) {
    const proxy = this.#proxies.get(peerId);
    if (!proxy) return false;
    this.#proxies.delete(peerId);
    this.#pending.delete(peerId);
    this.#onProxyGone(peerId, proxy);
    if (proxy.state !== "closed") proxy.close();
    return true;
  }

  /** leader 切换：整体撤离（不清空 requested，新 leader 会重建）。 */
  detachAll() {
    for (const peerId of [...this.#proxies.keys()]) {
      this.detach(peerId);
    }
  }

  /** leader 发来的帧 → 喂进对应代理。 */
  handleFrame(peerId, frame) {
    this.#proxies.get(peerId)?.receive(frame);
  }

  close() {
    for (const proxy of this.#proxies.values()) proxy.close();
    this.#proxies.clear();
    this.#pending.clear();
  }
}
