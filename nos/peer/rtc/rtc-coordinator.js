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

const DEFAULT_REQUEST_TIMEOUT = 10000;

export class RtcCoordinator {
  #getEntry;
  #onProxyPrimary;
  #onProxyGone;
  #hasLeader;
  #sendToLeader;
  #requestTimeout;
  #proxies = new Map();
  #pending = new Set();
  #requested = new Set();
  #timers = new Map();

  constructor({
    getEntry,
    onProxyPrimary,
    onProxyGone,
    hasLeader,
    sendToLeader,
    requestTimeout = DEFAULT_REQUEST_TIMEOUT,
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
    this.#requestTimeout = Number.isFinite(requestTimeout) && requestTimeout > 0
      ? requestTimeout
      : DEFAULT_REQUEST_TIMEOUT;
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
   * auto=false 是显式 requestRtc。两种意图都会记入 #requested：
   * leader 切换/出现后 reRequestAll() 依赖它重建，缺了就会"只恢复一次"。
   */
  request(peerId, { auto = false } = {}) {
    void auto;
    const entry = this.#getEntry(peerId);
    if (!entry) return false;
    this.#requested.add(peerId);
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
    // 无 leader 时直接返回：peerId 已在 #requested 里，leader 出现后
    // reRequestAll() 会自动补发，申请不会丢失。
    if (!this.#hasLeader()) return false;
    const entry = this.#getEntry(peerId);
    if (!entry || this.#proxies.has(peerId) || this.#pending.has(peerId)) return false;
    this.#pending.add(peerId);
    this.#armTimeout(peerId);
    try {
      this.#sendToLeader({ type: "rtc-open", peerId });
      return true;
    } catch {
      this.#clearPending(peerId);
      return false;
    }
  }

  #armTimeout(peerId) {
    this.#clearTimer(peerId);
    const timer = setTimeout(() => {
      this.#timers.delete(peerId);
      // 只清 pending；requested 保留，下一次 send/requestRtc 或 leader
      // 切换后的 reRequestAll() 仍可重试。
      if (this.#pending.has(peerId) && !this.#proxies.has(peerId)) {
        this.#pending.delete(peerId);
      }
    }, this.#requestTimeout);
    timer.unref?.();
    this.#timers.set(peerId, timer);
  }

  #clearTimer(peerId) {
    const timer = this.#timers.get(peerId);
    if (!timer) return;
    clearTimeout(timer);
    this.#timers.delete(peerId);
  }

  #clearPending(peerId) {
    this.#pending.delete(peerId);
    this.#clearTimer(peerId);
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
    this.#clearPending(peerId);
    this.#onProxyPrimary(peerId, proxy);
    return true;
  }

  /**
   * 代理失效/被替换：撤掉代理链路，回调宿主回落 Relay。
   * 注意 rtc-state closed（PC 建连失败）到达时并没有 proxy——
   * pending 必须无条件清理，否则该 peer 的后续 request 会被永久挡住。
   */
  detach(peerId) {
    this.#clearPending(peerId);
    const proxy = this.#proxies.get(peerId);
    if (!proxy) return false;
    this.#proxies.delete(peerId);
    this.#onProxyGone(peerId, proxy);
    if (proxy.state !== "closed") proxy.close();
    return true;
  }

  /**
   * 会话关闭时的完整清理：pending / requested / proxy 全部撤除。
   * 不同时清理的话，同一 peer 的新会话会被旧 pending 卡死。
   */
  forget(peerId) {
    this.#clearPending(peerId);
    this.#requested.delete(peerId);
    const proxy = this.#proxies.get(peerId);
    this.#proxies.delete(peerId);
    if (proxy && proxy.state !== "closed") proxy.close();
    return Boolean(proxy);
  }

  /**
   * leader 切换：整体撤离。pending 中尚未 attach 的申请同样要清——
   * 它们发给了旧 leader，新 leader 不会收到任何回应；
   * requested 保留，reRequestAll() 会向新 leader 重新申请。
   */
  detachAll() {
    for (const peerId of this.#pending) this.#clearPending(peerId);
    for (const peerId of [...this.#proxies.keys()]) {
      this.detach(peerId);
    }
  }

  /** leader 发来的帧 → 喂进对应代理。 */
  handleFrame(peerId, frame) {
    const proxy = this.#proxies.get(peerId);
    proxy?.receive(frame);
  }

  close() {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const proxy of this.#proxies.values()) proxy.close();
    this.#proxies.clear();
    this.#pending.clear();
  }
}
