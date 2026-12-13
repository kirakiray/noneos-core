/**
 * PeerSession（5.1 重写）
 *
 * 一个 PeerSession 对应一个远端用户，负责：
 * - 单调 seq 与累积 ACK
 * - 超时重传（所有消息都可靠）
 * - 接收端重排与去重
 * - 通过可替换的 Link 发送/接收二进制帧
 * - resync()：链路密钥轮换（对端重建会话）时重置两侧序号空间
 *
 * Link 契约（由 secure-link / mux / fake 实现）：
 *   onFrame(handler) -> unsubscribe
 *   onClose(handler) -> unsubscribe（可选）
 *   send(Uint8Array) -> Promise<void>
 *   close() -> void
 *   state -> "open" | "closed"
 *
 * 说明：旧版的 reliable:false（不可靠发送）已移除——不可靠帧消耗同一
 * seq 空间，一旦丢失会让接收端重排窗口永久卡住。需要不可靠传输时应
 * 使用独立帧类型，而不是复用数据序号。
 */
import {
  FrameFlags,
  FrameType,
  decodeFrame,
  encodeFrame,
} from "./framing.js";
import { Outbox } from "./outbox.js";
import { ReorderBuffer } from "./reorder-buffer.js";
import { toBytes } from "./bytes.js";

const defaultTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
  now: () => Date.now(),
};

export class PeerSession {
  #link;
  #timers;
  #ackTimeout;
  #maxRetries;
  #reorder;
  #outbox = new Outbox();
  #handlers = new Set();
  #closeHandlers = new Set();
  #unbindFrame = null;
  #unbindClose = null;
  #nextSeq = 1;
  #state = "new";
  #pingSeq = 1;
  #pings = new Map();
  #rtt = null;
  #closedReason = null;
  #onError;
  #maxInflight;
  #sendQueue = [];
  #heartbeatTimer = null;
  #heartbeatInterval;
  #heartbeatTimeout;

  constructor({
    link,
    ackTimeout = 800,
    maxRetries = 5,
    windowSize = 256,
    maxInflight = 64,
    heartbeatInterval = 15000,
    heartbeatTimeout = 3000,
    timers = defaultTimers,
    onError,
  } = {}) {
    if (!link) throw new TypeError("PeerSession requires a link");
    if (!Number.isFinite(ackTimeout) || ackTimeout <= 0) {
      throw new RangeError("ackTimeout must be a positive number");
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError("maxRetries must be a non-negative integer");
    }

    this.#link = link;
    this.#timers = { ...defaultTimers, ...timers };
    this.#ackTimeout = ackTimeout;
    this.#maxRetries = maxRetries;
    this.#reorder = new ReorderBuffer({ windowSize });
    this.#maxInflight = Math.max(1, Number.isInteger(maxInflight) ? maxInflight : 64);
    this.#heartbeatInterval = Number.isFinite(heartbeatInterval) && heartbeatInterval > 0 ? heartbeatInterval : 0;
    this.#heartbeatTimeout = Number.isFinite(heartbeatTimeout) && heartbeatTimeout > 0 ? heartbeatTimeout : 3000;
    this.#onError = onError || ((err) => console.error("[PeerSession]", err));
  }

  get state() {
    return this.#state;
  }

  get receivedThrough() {
    return this.#reorder.receivedThrough;
  }

  get rtt() {
    return this.#rtt;
  }

  /** 发送一次端到端 ping，返回 RTT（毫秒）。 */
  ping({ timeout = 3000 } = {}) {
    if (this.#state !== "open") {
      return Promise.reject(new Error("cannot ping a closed PeerSession"));
    }
    const nonce = String(this.#pingSeq++);
    const payload = new TextEncoder().encode(nonce);
    return new Promise((resolve, reject) => {
      const timer = this.#timers.setTimeout(() => {
        this.#pings.delete(nonce);
        reject(new Error("peer ping timeout"));
      }, timeout);
      this.#pings.set(nonce, {
        resolve,
        reject,
        timer,
        startedAt: this.#timers.now(),
      });
      Promise.resolve(
        this.#link.send(encodeFrame({ type: FrameType.PING, payload })),
      ).catch((err) => {
        const pending = this.#pings.get(nonce);
        if (!pending) return;
        this.#pings.delete(nonce);
        this.#timers.clearTimeout(pending.timer);
        pending.reject(err);
      });
    });
  }

  get pendingCount() {
    return this.#outbox.size;
  }

  get link() {
    return this.#link;
  }

  start() {
    if (this.#state === "open") return this;
    if (this.#state === "closed") throw new Error("PeerSession is closed");
    this.#state = "open";
    this.#unbindFrame = this.#link.onFrame((frame) => this.#handleFrame(frame));
    if (typeof this.#link.onClose === "function") {
      this.#unbindClose = this.#link.onClose(() => this.close("link closed"));
    }
    this.#startHeartbeat();
    return this;
  }

  onMessage(handler) {
    if (typeof handler !== "function") throw new TypeError("handler must be a function");
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  /** 会话关闭（心跳超时、链路关闭、主动 close）时触发一次。 */
  onClose(handler) {
    if (typeof handler !== "function") throw new TypeError("handler must be a function");
    if (this.#state === "closed") {
      handler({ reason: this.#closedReason });
      return () => {};
    }
    this.#closeHandlers.add(handler);
    return () => this.#closeHandlers.delete(handler);
  }

  /**
   * 发送一条可靠消息。
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|string} data
   * @param {{ via?: null | ((frame: Uint8Array) => Promise<void>) }} [options]
   *   via：可选的自定义发送通道（例如强制走某条 Relay 链路）
   * @returns {Promise<{ seq: number, acked: boolean, attempts: number }>}
   */
  async send(data, { via = null } = {}) {
    if (this.#state !== "open") {
      throw new Error(`cannot send in state "${this.#state}"`);
    }
    const payload = toBytes(data);
    if (this.#nextSeq > 0xffffffff) throw new Error("sequence exhausted");
    const seq = this.#nextSeq++;

    const entry = {
      seq,
      payload,
      attempts: 0,
      timer: null,
      settled: false,
      via,
      resolve: null,
      reject: null,
    };
    if (this.#outbox.size >= this.#maxInflight) {
      await new Promise((resolve, reject) => {
        this.#sendQueue.push({ resolve, reject });
      });
      if (this.#state !== "open") {
        throw new Error(`cannot send in state "${this.#state}"`);
      }
    }

    const promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    this.#outbox.add(entry);
    try {
      this.#transmit(entry);
    } catch (err) {
      if (entry.timer) this.#timers.clearTimeout(entry.timer);
      entry.timer = null;
      entry.settled = true;
      this.#outbox.delete(entry.seq);
      this.#releaseSlot();
      entry.reject(err);
    }
    return promise;
  }

  /**
   * 链路密钥轮换（对端重建了会话）时重置两侧序号空间：
   * - 丢弃未确认的发送（调用方会收到明确错误后自行重试）
   * - 重置接收重排窗口，重新从 seq=1 开始
   * 保留底层链路与心跳；发送中的 Promise 以 "session resynced" 拒绝。
   */
  resync() {
    if (this.#state !== "open") return;
    for (const entry of this.#outbox.entries()) {
      if (entry.timer) this.#timers.clearTimeout(entry.timer);
      entry.timer = null;
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(new Error("session resynced"));
      }
    }
    this.#outbox.clear();
    for (const waiter of this.#sendQueue.splice(0)) {
      waiter.reject(new Error("session resynced"));
    }
    this.#nextSeq = 1;
    this.#reorder.reset();
  }

  replaceLink(link) {
    if (!link) throw new TypeError("replaceLink requires a link");
    if (this.#state !== "open") throw new Error("PeerSession is not open");
    if (this.#unbindFrame) this.#unbindFrame();
    if (this.#unbindClose) this.#unbindClose();
    this.#link = link;
    this.#unbindFrame = link.onFrame((frame) => this.#handleFrame(frame));
    if (typeof link.onClose === "function") {
      this.#unbindClose = link.onClose(() => this.close("link closed"));
    }
    // 换链路后立即重发所有未确认消息（同一 seq，接收端去重）
    for (const entry of this.#outbox.entries()) {
      if (entry.timer) this.#timers.clearTimeout(entry.timer);
      entry.timer = null;
      entry.attempts = 0;
      this.#transmit(entry);
    }
  }

  close(reason = "closed") {
    if (this.#state === "closed") return;
    for (const pending of this.#pings.values()) {
      this.#timers.clearTimeout(pending.timer);
      pending.reject(new Error("PeerSession closed"));
    }
    this.#pings.clear();
    this.#state = "closed";
    this.#closedReason = reason;
    if (this.#heartbeatTimer) {
      this.#timers.clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    for (const waiter of this.#sendQueue.splice(0)) {
      waiter.reject(new Error(reason));
    }

    if (this.#unbindFrame) this.#unbindFrame();
    if (this.#unbindClose) this.#unbindClose();

    for (const entry of this.#outbox.entries()) {
      if (entry.timer) this.#timers.clearTimeout(entry.timer);
      entry.timer = null;
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(new Error(reason));
      }
    }
    this.#outbox.clear();

    try {
      this.#link.close?.();
    } catch {
      // 忽略 Link 关闭异常
    }

    const closeHandlers = [...this.#closeHandlers];
    this.#closeHandlers.clear();
    for (const handler of closeHandlers) {
      try {
        handler({ reason });
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  #transmit(entry) {
    if (entry.settled || this.#state !== "open") return;
    entry.attempts += 1;

    if (entry.timer) this.#timers.clearTimeout(entry.timer);
    entry.timer = this.#timers.setTimeout(() => {
      entry.timer = null;
      this.#handleTimeout(entry);
    }, this.#ackTimeout);

    const frame = encodeFrame({
      type: FrameType.DATA,
      flags: FrameFlags.RELIABLE,
      seq: entry.seq,
      ack: this.#reorder.receivedThrough,
      payload: entry.payload,
    });

    Promise.resolve()
      .then(() => (entry.via ? entry.via(frame) : this.#link.send(frame)))
      .catch((err) => {
        // 会话已关闭时的链路拒绝不再上报，避免关闭后刷屏。
        if (this.#state === "open") this.#onError(err);
      });
  }

  #handleTimeout(entry) {
    if (entry.settled || this.#outbox.get(entry.seq) !== entry) return;
    if (entry.attempts >= this.#maxRetries + 1) {
      entry.settled = true;
      this.#outbox.delete(entry.seq);
      this.#releaseSlot();
      entry.reject(new Error(`ack timeout after ${entry.attempts} attempt(s)`));
      return;
    }
    this.#transmit(entry);
  }

  #handleAck(ack) {
    for (const entry of this.#outbox.entries()) {
      if (entry.seq > ack) break;
      if (entry.timer) this.#timers.clearTimeout(entry.timer);
      entry.timer = null;
      this.#outbox.delete(entry.seq);
      this.#releaseSlot();
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve({ seq: entry.seq, acked: true, attempts: entry.attempts });
      }
    }
  }

  #handleFrame(frame) {
    let decoded;
    try {
      decoded = decodeFrame(frame);
    } catch (err) {
      this.#onError(err);
      return;
    }

    if (decoded.type === FrameType.ACK) {
      this.#handleAck(decoded.ack);
      return;
    }

    if (decoded.type === FrameType.PING) {
      Promise.resolve(
        this.#link.send(
          encodeFrame({ type: FrameType.PONG, payload: decoded.payload }),
        ),
      ).catch((err) => this.#onError(err));
      this.#sendAck();
      return;
    }

    if (decoded.type === FrameType.PONG) {
      const nonce = new TextDecoder().decode(decoded.payload);
      const pending = this.#pings.get(nonce);
      if (pending) {
        this.#pings.delete(nonce);
        this.#timers.clearTimeout(pending.timer);
        this.#rtt = this.#timers.now() - pending.startedAt;
        pending.resolve(this.#rtt);
      }
      return;
    }

    if (decoded.type !== FrameType.DATA) {
      return;
    }

    const result = this.#reorder.accept(decoded.seq, decoded.payload);
    if (result.status === "out-of-window") {
      this.#sendAck();
      return;
    }

    for (const message of result.messages) {
      for (const handler of this.#handlers) {
        try {
          handler(message.payload, { seq: message.seq });
        } catch (err) {
          this.#onError(err);
        }
      }
    }

    this.#sendAck();
  }

  #releaseSlot() {
    const next = this.#sendQueue.shift();
    if (next) next.resolve();
  }

  #startHeartbeat() {
    if (!this.#heartbeatInterval || this.#heartbeatTimer) return;
    this.#heartbeatTimer = this.#timers.setInterval(() => {
      if (this.#state !== "open") return;
      this.ping({ timeout: this.#heartbeatTimeout }).catch(() => {
        this.close("heartbeat timeout");
      });
    }, this.#heartbeatInterval);
    this.#heartbeatTimer?.unref?.();
  }

  #sendAck() {
    if (this.#state !== "open") return;
    const frame = encodeFrame({
      type: FrameType.ACK,
      ack: this.#reorder.receivedThrough,
    });
    Promise.resolve(this.#link.send(frame)).catch((err) => this.#onError(err));
  }
}
