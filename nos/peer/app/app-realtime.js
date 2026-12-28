/**
 * AppRealtime：openApp(appId) 上的应用级实时消息层。
 *
 * - send：应用级点对点发送（复用 PeerSession，信封带 appId/channel/meta）
 * - on("message")：接收远端消息（多标签页默认全标签页各收一份）
 * - claim()/release()/owner：跨标签页唯一 owner（Web Locks）
 * - broadcast()/on("tab")：本机同 app 标签页之间的本地广播（BroadcastChannel）
 *
 * 第一版 reliable:false 仍复用可靠有序会话，只是不等 ACK、立即返回。
 */
import { Emitter } from "../emitter.js";
import {
  APP_LARGE_CHUNK_BYTES,
  APP_DEFAULT_CHANNEL,
  APP_LIMITS,
  APP_MAX_LARGE_MESSAGE_BYTES,
  APP_TRANSFER_KIND,
  AppError,
  encodeAppFrame,
  encodeAppTransferFrame,
  normalizeAppContent,
  normalizeAppId,
  normalizeChannel,
  normalizeLargeAppContent,
} from "./app-frame.js";

const TAB_PROTOCOL = "__noneosAppTab";
const TAB_PROTOCOL_VERSION = 1;
const ALLOWED_EVENTS = new Set(["message", "tab", "owner", "error"]);
const DEFAULT_CLAIM_RECONCILE_MS = 1000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 30000;
const TRANSFER_WINDOW = 4;

const randomId = () => {
  try {
    return globalThis.crypto?.randomUUID?.()
      ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
};

export class AppRealtime {
  #node;
  #appId;
  #tabsMode;
  #emitter = new Emitter();
  #closed = false;
  #tabId = randomId();
  #channelName;
  #lockName;
  #bc = null;
  #owner = false;
  #exclusiveActive = false;
  #remoteOwnerTab = null;
  #claimPromise = null;
  #claimAbort = null;
  #releaseLockFn = null;
  #reconcileTimer = null;
  #onPageHide = null;
  #onPageShow = null;
  #largeTransfers = new Map();

  constructor(node, appId, { tabs = "all" } = {}) {
    if (!node || typeof node.on !== "function" || typeof node.peer !== "function") {
      throw new TypeError("AppRealtime requires a PeerUser-like node");
    }
    this.#node = node;
    this.#appId = normalizeAppId(appId);
    if (tabs !== "all" && tabs !== "single") {
      throw new TypeError('openApp tabs option must be "all" or "single"');
    }
    this.#tabsMode = tabs;
    this.#lockName = `noneos-app:${node.id}:${this.#appId}`;
    this.#channelName = `${this.#lockName}:tabs`;
    this.#setupTabChannel();

    this.#onPageHide = () => {
      // 页面进入 bfcache/关闭时释放 owner，等待中的其他标签页才能接管。
      if (this.#owner) this.release();
    };
    this.#onPageShow = () => {
      if (!this.#closed && this.#tabsMode === "single" && !this.#owner) {
        this.claim({ wait: true }).catch((err) => this.#emitError(err));
      }
    };
    globalThis.addEventListener?.("pagehide", this.#onPageHide);
    globalThis.addEventListener?.("pageshow", this.#onPageShow);

    this.#reconcileTimer = setInterval(
      () => this.#reconcileLocks(),
      DEFAULT_CLAIM_RECONCILE_MS,
    );
    this.#reconcileTimer?.unref?.();

    this.#postTab({ kind: "owner-query" });
    this.#reconcileLocks();

    if (this.#tabsMode === "single") {
      this.claim({ wait: true }).catch((err) => this.#emitError(err));
    }
  }

  get appId() {
    return this.#appId;
  }

  get limits() {
    return APP_LIMITS;
  }

  get owner() {
    return this.#owner;
  }

  get tabId() {
    return this.#tabId;
  }

  on(type, handler) {
    if (!ALLOWED_EVENTS.has(type)) {
      throw new TypeError(`unsupported app event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  #assertOpen() {
    if (this.#closed) throw new AppError("app-closed", "app service is closed");
  }

  #emitError(error) {
    if (this.#closed) return;
    this.#emitter.emit("error", error);
  }

  /* ------------------------------ 远端消息 ------------------------------ */

  async send(peerId, payload, {
    channel = APP_DEFAULT_CHANNEL,
    reliable = true,
    meta = null,
  } = {}) {
    this.#assertOpen();
    if (typeof peerId !== "string" || !peerId) {
      throw new AppError("invalid-peer", "peerId must be a non-empty string");
    }
    if (peerId === this.#node.id) {
      throw new AppError("invalid-peer", "cannot send to the local identity");
    }
    if (reliable !== undefined && typeof reliable !== "boolean") {
      throw new AppError("invalid-option", "reliable must be a boolean");
    }
    const normalizedReliable = reliable !== false;
    const frame = encodeAppFrame({
      appId: this.#appId,
      channel,
      payload,
      meta,
      reliable: normalizedReliable,
    });
    return this.#node.peer(peerId).send(frame, { reliable: normalizedReliable });
  }

  /**
   * 发送 1 MiB 以内的大消息：应用层按 64 KiB 分片，接收端 Core 重组后
   * 只触发一次 message；返回在接收端重组确认（ACK）后 resolve。
   */
  async sendLarge(peerId, payload, {
    channel = APP_DEFAULT_CHANNEL,
    meta = null,
    timeout = DEFAULT_TRANSFER_TIMEOUT_MS,
    signal = null,
    onProgress = null,
  } = {}) {
    this.#assertOpen();
    if (typeof peerId !== "string" || !peerId) {
      throw new AppError("invalid-peer", "peerId must be a non-empty string");
    }
    if (peerId === this.#node.id) {
      throw new AppError("invalid-peer", "cannot send to the local identity");
    }
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
      throw new AppError("invalid-option", "timeout must be a positive number");
    }
    if (onProgress != null && typeof onProgress !== "function") {
      throw new AppError("invalid-option", "onProgress must be a function");
    }
    if (
      signal != null
      && (typeof signal !== "object" || typeof signal.addEventListener !== "function")
    ) {
      throw new AppError("invalid-option", "signal must be an AbortSignal");
    }
    if (signal?.aborted) {
      throw new AppError("transfer-aborted", "transfer aborted");
    }

    const normalizedChannel = normalizeChannel(channel);
    const { data, meta: normalizedMeta } = normalizeLargeAppContent({ payload, meta });
    const totalBytes = data.byteLength;
    const chunkCount = totalBytes === 0 ? 0 : Math.ceil(totalBytes / APP_LARGE_CHUNK_BYTES);
    const transferId = randomId();
    const key = `${peerId}:${transferId}`;
    const peer = this.#node.peer(peerId);
    let resolveOuter;
    let rejectOuter;
    const promise = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });
    // 超时/取消可能在调用方 await 之前 settle；挂一个 noop handler 防止
    // Node 测试里出现 unhandled rejection，原 promise 仍会向调用方 reject。
    promise.catch(() => {});

    let finalized = false;
    let timer = null;
    let abortHandler = null;
    const sendAbort = () => {
      try {
        const abortFrame = encodeAppTransferFrame({
          kind: APP_TRANSFER_KIND.ABORT,
          appId: this.#appId,
          channel: normalizedChannel,
          transferId,
        });
        peer.send(abortFrame, { reliable: true }).catch(() => {});
      } catch {
        // ignore best-effort abort
      }
    };
    const finalize = (err, receipt) => {
      if (finalized) return;
      finalized = true;
      if (timer) clearTimeout(timer);
      if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
      this.#largeTransfers.delete(key);
      if (err) {
        sendAbort();
        rejectOuter(err);
      } else {
        resolveOuter(receipt);
      }
    };
    const pending = {
      onAck: () => finalize(null, {
        id: transferId,
        bytes: totalBytes,
        chunks: chunkCount,
        acked: true,
      }),
      cancel: (err) => finalize(err),
    };
    this.#largeTransfers.set(key, pending);
    timer = setTimeout(() => {
      finalize(new AppError(
        "transfer-timeout",
        `transfer timed out after ${timeout} ms`,
      ));
    }, timeout);
    timer.unref?.();
    if (signal) {
      abortHandler = () => finalize(new AppError("transfer-aborted", "transfer aborted"));
      signal.addEventListener("abort", abortHandler, { once: true });
    }

    let sent = 0;
    let chunksSent = 0;
    let startedAt = 0;
    let nextIndex = 0;
    const emitProgress = () => {
      if (typeof onProgress !== "function") return;
      const elapsed = Math.max(1, Date.now() - startedAt);
      const info = {
        sent,
        total: totalBytes,
        percent: totalBytes === 0 ? 100 : Math.min(100, Math.round((sent / totalBytes) * 100)),
        chunksSent,
        chunksTotal: chunkCount,
        bytesPerSecond: sent > 0 ? Math.round(sent / (elapsed / 1000)) : 0,
      };
      try {
        onProgress(info);
      } catch {
        // 进度回调异常不影响传输
      }
    };

    try {
      const beginFrame = encodeAppTransferFrame({
        kind: APP_TRANSFER_KIND.BEGIN,
        appId: this.#appId,
        channel: normalizedChannel,
        transferId,
        totalBytes,
        chunkCount,
        meta: normalizedMeta,
      });
      await peer.send(beginFrame, { reliable: true });
    } catch (err) {
      finalize(err);
      return promise;
    }
    if (finalized) return promise;

    if (chunkCount === 0) {
      emitProgress();
      return promise;
    }

    const runWorker = async () => {
      while (!finalized) {
        const index = nextIndex++;
        if (index >= chunkCount) return;
        const start = index * APP_LARGE_CHUNK_BYTES;
        const chunk = data.subarray(
          start,
          Math.min(start + APP_LARGE_CHUNK_BYTES, totalBytes),
        );
        let frame;
        try {
          frame = encodeAppTransferFrame({
            kind: APP_TRANSFER_KIND.CHUNK,
            appId: this.#appId,
            channel: normalizedChannel,
            transferId,
            totalBytes,
            chunkCount,
            chunkIndex: index,
            data: chunk,
          });
        } catch (err) {
          finalize(err);
          return;
        }
        try {
          await peer.send(frame, { reliable: true });
        } catch (err) {
          finalize(err);
          return;
        }
        if (finalized) return;
        if (!startedAt) startedAt = Date.now();
        sent += chunk.byteLength;
        chunksSent += 1;
        emitProgress();
      }
    };

    const workerCount = Math.min(TRANSFER_WINDOW, chunkCount);
    for (let i = 0; i < workerCount; i++) {
      runWorker().catch((err) => finalize(err));
    }
    return promise;
  }

  /** @internal 由 PeerService / PeerUser 在 Core 定向投递后调用 */
  _receive(event) {
    if (this.#closed) return;
    if (!event || event.appId !== this.#appId) return;
    const data = event.data instanceof Uint8Array
      ? new Uint8Array(event.data)
      : new Uint8Array(event.data ?? 0);
    const meta = event.meta ?? null;
    const metaBytes = meta ? new TextEncoder().encode(JSON.stringify(meta)).byteLength : 0;
    const limit = event.large === true
      ? APP_MAX_LARGE_MESSAGE_BYTES
      : APP_LIMITS.maxMessageBytes;
    if (data.byteLength + metaBytes > limit) return;
    if (!this.#shouldDeliverRemote()) return;
    this.#emitter.emit("message", {
      from: event.peerId,
      to: this.#node.id,
      appId: this.#appId,
      channel: event.channel ?? APP_DEFAULT_CHANNEL,
      data,
      meta,
      reliable: event.reliable !== false,
      large: event.large === true,
      via: event.via === "rtc" ? "rtc" : "relay",
      seq: event.seq ?? null,
      receivedAt: event.receivedAt ?? Date.now(),
    });
  }

  /** @internal PeerService / PeerUser 收到 Core 转发的传输确认时调用 */
  _receiveTransfer(event) {
    if (this.#closed) return;
    if (!event || event.appId !== this.#appId) return;
    const pending = this.#largeTransfers.get(`${event.peerId}:${event.transferId}`);
    pending?.onAck?.();
  }

  #shouldDeliverRemote() {
    if (this.#tabsMode === "single") return this.#owner;
    return this.#owner || !this.#exclusiveActive;
  }

  /* ------------------------------ 本地标签页 ----------------------------- */

  #setupTabChannel() {
    const BroadcastChannelImpl = globalThis.BroadcastChannel;
    if (typeof BroadcastChannelImpl !== "function") return;
    try {
      this.#bc = new BroadcastChannelImpl(this.#channelName);
      this.#bc.onmessage = (event) => this.#handleTabMessage(event.data);
      this.#bc.unref?.();
    } catch {
      this.#bc = null;
    }
  }

  #postTab(payload) {
    if (!this.#bc) return false;
    try {
      this.#bc.postMessage({
        [TAB_PROTOCOL]: TAB_PROTOCOL_VERSION,
        appId: this.#appId,
        fromTab: this.#tabId,
        ...payload,
      });
      return true;
    } catch {
      return false;
    }
  }

  #handleTabMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message[TAB_PROTOCOL] !== TAB_PROTOCOL_VERSION) return;
    if (message.appId !== this.#appId) return;
    if (message.fromTab === this.#tabId) return;
    if (message.kind === "owner") {
      this.#exclusiveActive = true;
      this.#remoteOwnerTab = message.fromTab;
      return;
    }
    if (message.kind === "release") {
      if (this.#remoteOwnerTab === message.fromTab) {
        this.#remoteOwnerTab = null;
        this.#exclusiveActive = this.#owner;
      }
      return;
    }
    if (message.kind === "owner-query") {
      if (this.#owner) this.#postTab({ kind: "owner" });
      return;
    }
    if (message.kind === "message") {
      const raw = message.data;
      const data = raw instanceof Uint8Array
        ? new Uint8Array(raw)
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : null;
      if (!data) return;
      const meta = message.meta ?? null;
      const metaBytes = meta ? new TextEncoder().encode(JSON.stringify(meta)).byteLength : 0;
      if (data.byteLength + metaBytes > APP_LIMITS.maxMessageBytes) return;
      this.#emitter.emit("tab", {
        fromTab: message.fromTab,
        data,
        meta,
        receivedAt: message.receivedAt ?? Date.now(),
      });
    }
  }

  broadcast(payload, { meta = null } = {}) {
    this.#assertOpen();
    const { data, meta: normalizedMeta } = normalizeAppContent({ payload, meta });
    const receivedAt = Date.now();
    return this.#postTab({
      kind: "message",
      data,
      meta: normalizedMeta,
      receivedAt,
    });
  }

  /* --------------------------------- owner -------------------------------- */

  #locksAvailable() {
    return typeof globalThis.navigator?.locks?.request === "function";
  }

  #setOwner(owner) {
    if (this.#owner === owner) return;
    this.#owner = owner;
    if (owner) {
      this.#exclusiveActive = true;
      this.#remoteOwnerTab = null;
      this.#postTab({ kind: "owner" });
    } else {
      this.#exclusiveActive = false;
      this.#remoteOwnerTab = null;
      this.#postTab({ kind: "release" });
    }
    this.#emitter.emit("owner", { owner });
  }

  async claim({ wait = false } = {}) {
    this.#assertOpen();
    if (typeof wait !== "boolean") {
      throw new AppError("invalid-option", "wait must be a boolean");
    }
    if (this.#owner) return { owner: true, release: () => this.release() };
    if (this.#claimPromise) return this.#claimPromise;

    if (!this.#locksAvailable()) {
      // 无 Web Locks 环境（老浏览器/Node）：退化为当前上下文单活。
      this.#setOwner(true);
      return { owner: true, release: () => this.release() };
    }

    let resolveClaim;
    let rejectClaim;
    const promise = new Promise((resolve, reject) => {
      resolveClaim = resolve;
      rejectClaim = reject;
    });
    this.#claimPromise = promise;
    const controller = new AbortController();
    this.#claimAbort = controller;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (this.#claimPromise === promise) this.#claimPromise = null;
      resolveClaim(result);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (this.#claimPromise === promise) this.#claimPromise = null;
      rejectClaim(err);
    };
    try {
      const request = globalThis.navigator.locks.request(
        this.#lockName,
        wait
          ? { signal: controller.signal }
          : { ifAvailable: true },
        (lock) => {
          if (!lock || this.#closed) {
            if (this.#claimAbort === controller) this.#claimAbort = null;
            finish({ owner: false });
            return undefined;
          }
          this.#claimAbort = null;
          let releaseLock;
          const held = new Promise((resolveHeld) => {
            releaseLock = resolveHeld;
          });
          this.#releaseLockFn = releaseLock;
          this.#setOwner(true);
          finish({ owner: true, release: () => this.release() });
          return held;
        },
      );
      // request 在释放锁后才 settle；释放后的 resolve 无需处理。
      request?.then?.(() => {}, (err) => {
        if (this.#claimAbort === controller) this.#claimAbort = null;
        if (err?.name === "AbortError") finish({ owner: false });
        else fail(err);
      });
    } catch (err) {
      this.#claimAbort = null;
      fail(err);
    }
    return promise;
  }

  release() {
    if (this.#claimAbort) {
      try {
        this.#claimAbort.abort();
      } catch {
        // ignore
      }
      this.#claimAbort = null;
    }
    if (!this.#owner) return false;
    const releaseLock = this.#releaseLockFn;
    this.#releaseLockFn = null;
    this.#setOwner(false);
    releaseLock?.();
    return true;
  }

  #reconcileLocks() {
    if (this.#closed || this.#owner) return;
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.query !== "function") return;
    locks.query()
      .then((state) => {
        if (this.#closed || this.#owner) return;
        const held = (state?.held || []).some((entry) => entry?.name === this.#lockName);
        if (held) {
          if (!this.#exclusiveActive) this.#exclusiveActive = true;
          return;
        }
        if (this.#exclusiveActive) {
          this.#exclusiveActive = false;
          this.#remoteOwnerTab = null;
        }
      })
      .catch(() => {});
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of [...this.#largeTransfers.values()]) {
      try {
        pending.cancel?.(new AppError("app-closed", "app service is closed"));
      } catch {
        // ignore
      }
    }
    if (this.#owner) {
      const releaseLock = this.#releaseLockFn;
      this.#releaseLockFn = null;
      this.#setOwner(false);
      releaseLock?.();
    }
    if (this.#claimAbort) {
      try {
        this.#claimAbort.abort();
      } catch {
        // ignore
      }
      this.#claimAbort = null;
    }
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
    if (this.#onPageHide) {
      globalThis.removeEventListener?.("pagehide", this.#onPageHide);
      this.#onPageHide = null;
    }
    if (this.#onPageShow) {
      globalThis.removeEventListener?.("pageshow", this.#onPageShow);
      this.#onPageShow = null;
    }
    try {
      this.#bc?.close?.();
    } catch {
      // ignore
    }
    this.#bc = null;
    this.#emitter.clear();
  }
}
