/**
 * RelayPool：Relay 连接生命周期管理。
 *
 * 职责（从 PeerCore 拆出，让 Core 专注会话与编排）：
 * - transport 建立 / ECDSA 认证 / mux 装配
 * - 意外断开的指数退避重连（复用同一 entry 对象，退避链不会断）
 * - RTT 探测与评分（EWMA + 失败率）
 * - disconnectRelay（永久关闭）/ dropRelay（模拟意外断开）/ reconnectRelay
 *
 * 不感知会话：transport 意外关闭时通过 "closed" 事件把 entry 交给宿主，
 * 由宿主决定候选链路切换与会话去留。
 */
import { Emitter } from "./emitter.js";
import { RelayMux } from "./protocol/mux.js";
import { WebSocketTransport } from "./protocol/transport.js";
import { authenticateTransport } from "./auth.js";
import { lookupService, registerServices } from "./services.js";

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30000;
const PROBE_INTERVAL = 15000;
const PROBE_TIMEOUT = 2000;
const PROBE_APP_ID = "__noneos_probe__";

export class RelayPool {
  #createTransport;
  #authenticate;
  #onMuxLink;
  #getLocalId;
  #getServing;
  #emitter = new Emitter();
  #relays = new Map();
  #stats = new Map();
  #probeTimer = null;
  #closed = false;

  constructor({
    createTransport = null,
    authenticate,
    onMuxLink,
    getLocalId,
    getServing,
  } = {}) {
    if (typeof authenticate !== "function") {
      throw new TypeError("RelayPool requires authenticate()");
    }
    if (typeof onMuxLink !== "function") {
      throw new TypeError("RelayPool requires onMuxLink()");
    }
    if (typeof getLocalId !== "function") {
      throw new TypeError("RelayPool requires getLocalId()");
    }
    this.#createTransport = createTransport;
    this.#authenticate = authenticate;
    this.#onMuxLink = onMuxLink;
    this.#getLocalId = getLocalId;
    this.#getServing = getServing ?? (() => []);
  }

  on(type, handler) {
    if (!["closed", "state"].includes(type)) {
      throw new TypeError(`unsupported RelayPool event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  normalizeRelayUrl(url) {
    const base = globalThis.self?.location?.href
      ?? globalThis.location?.href
      ?? "http://localhost";
    return new URL(url, base).toString();
  }

  async ensureRelay(url) {
    if (!url) throw new Error("connect requires a relay url");
    const relayUrl = this.normalizeRelayUrl(url);
    const existing = this.#relays.get(relayUrl);
    // 并发请求共享同一次连接尝试。
    if (existing?.pending) return existing.pending;
    if (existing && existing.state === "open") return existing;
    if (this.#closed) throw new Error("RelayPool is closed");

    // 关键：复用既有 entry 对象（只重置字段），绝不替换。
    // #scheduleReconnect 的定时器闭包持有旧 entry，并用
    // `#relays.get(url) !== entry` 判断是否还要继续退避——一旦这里换成
    // 新对象，重连失败一次后整条退避链就断了。
    const entry = existing ?? {
      url: relayUrl,
      state: "connecting",
      transport: null,
      mux: null,
      attempts: 0,
      timer: null,
      pending: null,
      everOpened: false,
    };
    entry.state = "connecting";
    entry.transport = null;
    entry.mux = null;
    entry.pending = null;
    this.#relays.set(relayUrl, entry);

    const promise = (async () => {
      const transport = this.#createTransport
        ? this.#createTransport(relayUrl)
        : new WebSocketTransport(relayUrl);
      entry.transport = transport;
      // 代际隔离：close 回调必须携带 transport 并与 entry.transport 比对。
      // entry 会被 ensureRelay 复用（重连成功后指向新 transport），旧
      // WebSocket 迟到的 onclose 若只带 entry，就会误伤新连接的会话链路。
      transport.onClose(() => {
        if (entry.transport !== transport || entry.state !== "open") return;
        this.#handleRelayClose(entry);
      });

      await transport.connect();
      await this.#authenticate({ transport, relayUrl });
      entry.mux = new RelayMux({ transport, localId: this.#getLocalId() });
      entry.mux.onLink((link) => this.#onMuxLink(entry, link));
      entry.state = "open";
      entry.attempts = 0;
      entry.everOpened = true;

      // 重连后重新声明宿主 serve() 过的服务。
      const serving = this.#getServing();
      if (serving.length > 0) {
        registerSafely(transport, serving);
      }
      this.#emitter.emit("state", { state: "open", relay: relayUrl });
      this.#startProbeLoop();
      return entry;
    })();
    entry.pending = promise;
    // finally 的派生 promise 被拒绝时会变成 unhandledRejection，必须接住。
    promise.finally(() => {
      if (entry.pending === promise) entry.pending = null;
    }).catch(() => {});

    try {
      return await promise;
    } catch (err) {
      entry.state = "closed";
      try {
        entry.transport?.close?.();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  #handleRelayClose(entry) {
    if (this.#closed) return;
    if (entry.state === "open") {
      entry.state = "closed";
      try {
        entry.transport?.close?.();
      } catch {
        // ignore
      }
      // 宿主负责候选链路切换与会话去留。
      this.#emitter.emit("closed", entry);
      this.#emitter.emit("state", { state: "reconnecting", relay: entry.url });
    }
    // 只有成功连过的 Relay 才自动重连；从未连上的（如地址错误）保持关闭。
    if (entry.everOpened) this.#scheduleReconnect(entry);
  }

  #scheduleReconnect(entry) {
    if (this.#closed || entry.timer || !entry.everOpened) return;
    if (this.#relays.get(entry.url) !== entry) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** entry.attempts, RECONNECT_MAX_MS);
    entry.attempts += 1;
    const timer = setTimeout(() => {
      entry.timer = null;
      if (this.#closed) return;
      if (this.#relays.get(entry.url) !== entry) return;
      this.ensureRelay(entry.url).catch(() => this.#scheduleReconnect(entry));
    }, delay);
    timer.unref?.();
    entry.timer = timer;
  }

  async disconnectRelay(url) {
    const relayUrl = this.normalizeRelayUrl(url);
    const entry = this.#relays.get(relayUrl);
    if (!entry) return false;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    // 先标记关闭并解除 transport 引用，再物理关闭：旧 transport 迟到的
    // close 事件会被代际检查拦下，不会重复发 "closed"。
    const transport = entry.transport;
    entry.state = "closed";
    entry.transport = null;
    this.#relays.delete(relayUrl);
    this.#emitter.emit("closed", { url: relayUrl, permanent: true });
    try {
      entry.mux?.close("disconnected");
      transport?.close?.();
    } catch {
      // ignore
    }
    this.#emitter.emit("state", { state: "closed", relay: relayUrl });
    return true;
  }

  /**
   * 模拟意外断开：只关闭底层 transport，不清除 Relay 记录，
   * 因此会走指数退避自动重连（区别于 disconnectRelay 的永久关闭）。
   * 测试与诊断用。
   */
  async dropRelay(url) {
    const relayUrl = this.normalizeRelayUrl(url);
    const entry = this.#relays.get(relayUrl);
    if (!entry || entry.state !== "open") return false;
    try {
      entry.transport?.close?.();
    } catch {
      // ignore
    }
    return true;
  }

  async reconnectRelay(url) {
    await this.disconnectRelay(url);
    const relayUrl = this.normalizeRelayUrl(url);
    const entry = this.#relays.get(relayUrl);
    if (entry) entry.attempts = 0;
    await this.ensureRelay(url);
    return true;
  }

  entryFor(url) {
    return this.#relays.get(this.normalizeRelayUrl(url)) ?? null;
  }

  /** 所有处于 open 状态的 Relay entry（按评分升序）。 */
  openEntries() {
    return [...this.#relays.values()]
      .filter((entry) => entry.state === "open")
      .sort((a, b) => this.score(a) - this.score(b));
  }

  /** 评分：EWMA RTT ×（1 + 失败率 × 4），越小越优；无样本排最后。 */
  score(entry) {
    const stats = this.#stats.get(entry.url);
    if (!stats || stats.samples === 0) return Number.POSITIVE_INFINITY;
    return stats.rtt * (1 + stats.failureRate * 4);
  }

  relayStats() {
    return [...this.#relays.values()]
      .filter((entry) => entry.state === "open")
      .map((entry) => ({
        url: entry.url,
        state: entry.state,
        ...(this.#stats.get(entry.url) || {}),
      }));
  }

  async probeNow() {
    await Promise.allSettled(
      this.openEntries().map((entry) => this.#probeEntry(entry)),
    );
    return this.relayStats();
  }

  #startProbeLoop() {
    if (this.#probeTimer) return;
    this.#probeTimer = setInterval(() => {
      this.probeNow().catch(() => {});
    }, PROBE_INTERVAL);
    this.#probeTimer.unref?.();
  }

  async #probeEntry(entry) {
    const previous = this.#stats.get(entry.url) || {
      rtt: 0,
      samples: 0,
      failures: 0,
      attempts: 0,
      failureRate: 0,
    };
    const attempts = previous.attempts + 1;
    const started = Date.now();
    try {
      await Promise.race([
        lookupService({ transport: entry.transport, appId: PROBE_APP_ID }),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error("probe timeout")), PROBE_TIMEOUT).unref?.();
        }),
      ]);
      const measured = Date.now() - started;
      const rtt = previous.samples === 0 ? measured : previous.rtt * 0.7 + measured * 0.3;
      this.#stats.set(entry.url, {
        rtt,
        samples: previous.samples + 1,
        failures: previous.failures,
        attempts,
        failureRate: previous.failures / attempts,
      });
    } catch {
      this.#stats.set(entry.url, {
        ...previous,
        attempts,
        failures: previous.failures + 1,
        failureRate: (previous.failures + 1) / attempts,
      });
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#probeTimer) {
      clearInterval(this.#probeTimer);
      this.#probeTimer = null;
    }
    for (const entry of this.#relays.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.mux?.close("closed");
      } catch {
        // ignore
      }
    }
    this.#relays.clear();
  }

  /* 供 snapshot 列出全部 entry（含 closed）。 */
  allEntries() {
    return [...this.#relays.values()].map((entry) => ({
      url: entry.url,
      state: entry.state,
    }));
  }
}

function registerSafely(transport, appIds) {
  registerServices({ transport, appIds }).catch((err) => {
    console.warn("[RelayPool] re-register services failed:", err);
  });
}
