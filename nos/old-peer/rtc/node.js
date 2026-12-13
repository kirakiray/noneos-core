/**
 * RtcNode：每个 PeerRuntime 一个的 RTC 协调器（内部实现）
 *
 * 它不持有 RTCPeerConnection；真正的 PC/DataChannel 在 leader 标签页的
 * RtcLeader 里，由 SharedWorker Hub 通过 MessagePort 代理。
 *
 * 职责：
 * - 每个 peer 只向一个 RelayNode 发起一次 RTC 请求，避免多 Relay 重复建 PC
 * - 当原 RelayNode 关闭时，允许换一条 Relay 重新请求
 * - 是否真的升级由 Hub/leader 决定；失败时继续走 Relay
 */
export class RtcNode {
  #runtime;
  #wanted = new Map();

  constructor(runtime) {
    if (!runtime) throw new TypeError("RtcNode requires a PeerRuntime");
    this.#runtime = runtime;
  }

  get runtime() {
    return this.#runtime;
  }

  /** peer 首次经过某条 Relay 时调用；同一 peer 只保留一个请求节点。 */
  ensure(peerId, relayNode) {
    if (!peerId || !relayNode || relayNode.state !== "open") return false;
    const current = this.#wanted.get(peerId);
    if (current === relayNode) return true;
    if (current && current.state === "open") return false;

    this.#wanted.set(peerId, relayNode);
    Promise.resolve(relayNode.requestRtc(peerId)).catch((err) => {
      if (relayNode.state === "open") {
        console.warn("[RtcNode] request failed:", err?.message || err);
      }
    });
    return true;
  }

  release(peerId) {
    this.#wanted.delete(peerId);
  }

  close() {
    this.#wanted.clear();
  }

  get peers() {
    return [...this.#wanted.keys()];
  }
}
