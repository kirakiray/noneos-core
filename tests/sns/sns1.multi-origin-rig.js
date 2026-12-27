const CHANNEL = "sns-sb-multi-origin";
const PORTS = [3011, 3012, 3013, 3014];

const uniqueSuffix = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * 一个用户对应一个独立 origin 的 iframe：3011、3012、3013、3014 各自
 * 拥有自己的 IndexedDB/localStorage，但通过同一个 Relay 互相通信。
 */
export class MultiOriginSnsRig {
  constructor(label) {
    const suffix = uniqueSuffix();
    this.label = label;
    this.appId = `sns-sb-${label}-${suffix}`;
    this.relay = `ws://${location.hostname || "localhost"}:8081`;
    this.origins = PORTS.map((port) => `${location.protocol}//${location.hostname || "localhost"}:${port}`);
    this.frames = [];
  }

  async add(name) {
    const index = this.frames.length;
    if (index >= this.origins.length) throw new Error("MultiOriginSnsRig only has four ports");
    const frame = new SnsTestFrame({
      origin: this.origins[index],
      account: `sns-sb-${this.label}-${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      appId: this.appId,
      relay: this.relay,
      name,
    });
    this.frames.push(frame);
    await frame.ready;
    return frame;
  }

  async close() {
    await Promise.all(this.frames.map((frame) => frame.close().catch(() => {})));
  }
}

export class SnsTestFrame {
  constructor({ origin, account, appId, relay, name }) {
    this.origin = origin;
    this.account = account;
    this.appId = appId;
    this.name = name;
    this.userId = null;
    this.requests = new Map();
    this.nextRequestId = 1;
    this.closed = false;
    this.closing = false;
    this.frame = document.createElement("iframe");
    this.frame.title = `SNS test frame: ${name}`;
    this.frame.style.cssText = "position:fixed;left:-10000px;top:0;width:2px;height:2px;border:0;opacity:0;";
    this.frame.setAttribute("aria-hidden", "true");

    this.onMessage = (event) => {
      if (event.source !== this.frame.contentWindow) return;
      const data = event.data;
      if (!data || data.channel !== CHANNEL) return;

      if (data.type === "ready") {
        this.userId = data.userId;
        this.actualOrigin = data.origin;
        this._resolveReady?.(this);
        return;
      }
      if (data.type === "fatal") {
        this._rejectReady?.(new Error(data.message || "test frame failed"));
        return;
      }
      if (data.type !== "reply") return;
      const pending = this.requests.get(data.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.requests.delete(data.id);
      if (data.ok) pending.resolve(data.result);
      else pending.reject(new Error(data.error?.message || "SNS test frame RPC failed"));
    };

    this.ready = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
      this._readyTimer = setTimeout(() => {
        reject(new Error(`SNS test frame did not become ready: ${this.name} @ ${this.origin}`));
      }, 30000);
    }).then((frame) => {
      clearTimeout(this._readyTimer);
      return frame;
    }, (error) => {
      clearTimeout(this._readyTimer);
      throw error;
    });

    window.addEventListener("message", this.onMessage);
    document.body.append(this.frame);
    const url = new URL("/tests/sns/sns1.multi-origin-frame.html", origin);
    url.searchParams.set("account", account);
    url.searchParams.set("appId", appId);
    url.searchParams.set("relay", relay);
    this.frame.src = url.href;
  }

  call(method, ...args) {
    if (this.closed) return Promise.reject(new Error(`SNS frame already closed: ${this.name}`));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`SNS frame RPC timeout: ${this.name}.${method}`));
      }, 30000);
      this.requests.set(id, { resolve, reject, timer });
      this.frame.contentWindow.postMessage({
        channel: CHANNEL,
        id,
        method,
        args,
      }, this.origin);
    });
  }

  async close() {
    if (this.closed || this.closing) return;
    this.closing = true;
    try {
      if (this.userId) await this.call("close");
    } catch {}
    this.closed = true;
    for (const pending of this.requests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`SNS frame closed: ${this.name}`));
    }
    this.requests.clear();
    window.removeEventListener("message", this.onMessage);
    this.frame.remove();
  }
}

export const sameMembers = (left, right) => {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
};
