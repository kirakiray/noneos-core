/**
 * Peer：远端用户句柄
 *
 * 业务层通过它订阅某个人的消息、观察连接状态、发送数据。
 * 不暴露 PeerSession / Link / MessagePort 等传输细节。
 */
import { Emitter } from "./emitter.js";
import { toBytes } from "./bytes.js";
import { PeerCard } from "./card.js";

const PEER_STATES = new Set(["idle", "connecting", "open", "closed"]);

export class PeerMessage {
  #data;

  constructor({ from, to, data, seq = null, via = "relay", receivedAt = Date.now() } = {}) {
    if (typeof from !== "string" || !from) {
      throw new TypeError("PeerMessage.from must be a non-empty string");
    }
    if (typeof to !== "string" || !to) {
      throw new TypeError("PeerMessage.to must be a non-empty string");
    }
    this.from = from;
    this.to = to;
    this.seq = seq;
    this.via = via === "rtc" ? "rtc" : "relay";
    this.receivedAt = receivedAt;
    this.#data = toBytes(data);
  }

  get data() {
    return this.#data.slice();
  }

  get byteLength() {
    return this.#data.byteLength;
  }

  get text() {
    return new TextDecoder().decode(this.#data);
  }

  json() {
    return JSON.parse(this.text);
  }
}

export class MessageReceipt {
  constructor({ to, seq = null, acked = false, attempts = 0 } = {}) {
    this.to = to;
    this.seq = seq;
    this.acked = acked;
    this.attempts = attempts;
  }
}

export class Peer {
  #runtime;
  #id;
  #state = "idle";
  #card = null;
  #rtt = null;
  #transport = "relay";
  #emitter = new Emitter();

  constructor(runtime, id) {
    if (!runtime || typeof runtime.send !== "function") {
      throw new TypeError("Peer requires a PeerRuntime");
    }
    if (typeof id !== "string" || !id) {
      throw new TypeError("Peer id must be a non-empty string");
    }
    this.#runtime = runtime;
    this.#id = id;
  }

  get id() {
    return this.#id;
  }

  get userId() {
    return this.#id;
  }

  get state() {
    return this.#state;
  }

  get card() {
    return this.#card;
  }

  get rtt() {
    return this.#rtt;
  }

  get transport() {
    return this.#transport;
  }

  get relay() {
    return this.#runtime.relayFor?.(this.#id)?.relay ?? null;
  }

  async ping(options = {}) {
    const result = await this.#runtime.ping(this.#id, options);
    this.#rtt = result?.rtt ?? null;
    this.#transport = result?.transport ?? this.#transport;
    if (this.#state === "idle") this.#setState("open");
    return this.#rtt;
  }

  on(type, handler) {
    if (!["message", "state", "card", "error"].includes(type)) {
      throw new TypeError(`unsupported Peer event: ${type}`);
    }
    return this.#emitter.on(type, handler);
  }

  send(data, options = {}) {
    // 会话可能因心跳/链路抖动关闭；再次发送时允许重新建立会话。
    if (this.#state === "idle" || this.#state === "closed") {
      this.#setState("connecting");
    }
    return this.#runtime
      .send(this.#id, data, options)
      .then((receipt) => {
        this.#setState("open");
        return receipt;
      })
      .catch((err) => {
        if (this.#state === "connecting") this.#setState("idle");
        this.#emitter.emit("error", err);
        throw err;
      });
  }

  sendText(text) {
    return this.send(new TextEncoder().encode(String(text)));
  }

  sendJson(value) {
    return this.send(new TextEncoder().encode(JSON.stringify(value)));
  }

  /** @internal 由 PeerRuntime 在收到消息时调用 */
  _receive(message) {
    this.#setState("open");
    this.#emitter.emit("message", message);
  }

  /** @internal 由 PeerRuntime 在收到远端卡片时调用 */
  _setCard(card) {
    this.#card = PeerCard.from(card);
    this.#emitter.emit("card", this.#card);
  }

  /** @internal 由 PeerRuntime 在 Hub 报告会话建立时调用 */
  _markOpen() {
    this.#setState("open");
  }

  /** @internal */
  _close(reason = "closed") {
    if (this.#state === "closed") return;
    this.#setState("closed", reason);
  }

  #setState(next, reason) {
    if (!PEER_STATES.has(next)) throw new Error(`unknown peer state: ${next}`);
    if (this.#state === next) return;
    const previous = this.#state;
    this.#state = next;
    this.#emitter.emit("state", { state: next, previous, reason });
  }
}
