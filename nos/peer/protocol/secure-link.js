/**
 * SecureLink：链路层握手 + 整帧加密
 *
 * 为什么在链路层做：PeerSession 的 16 字节头（seq/ack/type/flags）也是
 * 攻击面。把整个内层帧一起加密后，中继既看不到内容，也改不了序号和 ACK。
 *
 * 线上格式（mux 内层 payload）：
 *   u8 0 = hello  + UTF-8 JSON（明文，但带长期身份签名）
 *   u8 1 = sealed + iv(12) + AES-GCM(ciphertext+tag)
 *
 * 握手：
 *   - 每端生成一次性的 ECDH P-256 临时密钥 + 16 字节随机 nonce
 *   - hello 用长期身份私钥签名 from/to/nonce/ephemeralPublicKey
 *   - 双方校验 hello 签名、userId == sha256(publicKey)、from/to 匹配
 *   - 会话密钥 = HKDF(ECDH(临时私钥, 对端临时公钥), salt = 双方 nonce, info = 双方临时公钥)
 *
 * 与旧版的差异（5.1）：
 *   - 多链路：一个 SecureLink 可同时挂多条底层链路（多条 Relay / RTC 代理），
 *     入站帧来自任意链路；出站走当前主链路；收到对端 hello 的链路自动成为主链路
 *     （对端从哪里敲门，就从哪里回话）。
 *   - 密钥轮换：对端重建会话后会送来新的 hello（新临时公钥）。校验通过且
 *     isReplayedHello 判定非重放后，就地换密钥并通过 onHandshake({ rotated })
 *     通知上层重置会话序号（旧会话的 seq 空间作废）。
 *   - hello 重放防护：同一对端出现过的临时公钥不会再次接受（由上层缓存判定），
 *     中继无法用旧 hello 反复打断新握手。
 *   - 握手排队溢出时 send() 显式 reject，不再静默丢弃。
 *
 * 效果：
 *   - 整帧 AEAD：改 seq/ack/type 或密文都会解密失败
 *   - 每次会话 nonce/临时密钥都不同：旧会话的帧无法在新会话解密
 *   - 临时 ECDH：记录流量后再拿到身份私钥也解不开历史
 *   - 中继替换公钥会破坏 hello 签名，MITM 失败
 *
 * 握手帧本身是明文，只包含公钥、nonce 和签名，不含业务数据。
 */
import { getHash } from "../../util/hash/get-hash.js";
import { verifySignature } from "../identity/identity.js";

const KIND_HELLO = 0;
const KIND_SEALED = 1;
const IV_BYTES = 12;
const NONCE_BYTES = 16;
const INFO = "noneos-peer-secure-link-v1";
const DEFAULT_HELLO_INTERVAL = 1500;
const DEFAULT_HELLO_RETRIES = 6;
const MAX_BUFFERED_FRAMES = 128;
const MAX_OPEN_FAILURES = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytesToBase64 = (value) => {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const base64ToBytes = (value) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

const concatBytes = (...parts) => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const randomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));

const helloPayload = (hello) =>
  `${INFO}|hello|${hello.from}|${hello.to}|${hello.nonce}|${hello.ephemeralPublicKey}`;

export class SecureLink {
  #identity;
  #remoteId;
  #resolvePublicKey;
  #onHandshake;
  #isReplayedHello;
  #helloInterval;
  #helloRetries;

  #links = new Map(); // link -> { onFrame, onClose }
  #primary = null;
  #state = "open";
  #frameHandler = null;
  #closeHandler = null;

  #localPromise = null;
  #local = null;
  #remote = null;
  #key = null;
  #ready = false;
  #closed = false;
  #readyPromise;
  #readyResolve = null;
  #readyReject = null;

  #outbox = [];
  #incoming = [];
  #sendChain = Promise.resolve();
  #receiveChain = Promise.resolve();
  #helloTimer = null;
  #helloAttempts = 0;
  #helloTask = null;
  #pendingHello = null;
  #openFailures = 0;

  constructor({
    identity,
    remoteId,
    resolvePublicKey,
    onHandshake = null,
    isReplayedHello = null,
    helloInterval = DEFAULT_HELLO_INTERVAL,
    helloRetries = DEFAULT_HELLO_RETRIES,
  } = {}) {
    if (!identity?.userId || typeof identity.sign !== "function") {
      throw new TypeError("SecureLink requires an identity with a private key");
    }
    if (typeof resolvePublicKey !== "function") {
      throw new TypeError("SecureLink requires resolvePublicKey");
    }
    if (typeof remoteId !== "string" || !remoteId) {
      throw new TypeError("SecureLink requires remoteId");
    }

    this.#identity = identity;
    this.#remoteId = remoteId;
    this.#resolvePublicKey = resolvePublicKey;
    this.#onHandshake = typeof onHandshake === "function" ? onHandshake : null;
    this.#isReplayedHello = typeof isReplayedHello === "function" ? isReplayedHello : null;
    this.#helloInterval = helloInterval;
    this.#helloRetries = helloRetries;
    this.#readyPromise = new Promise((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    this.#readyPromise.catch(() => {});
  }

  get remoteId() {
    return this.#remoteId;
  }

  get state() {
    return this.#state;
  }

  /** 握手是否完成；测试和调试用。 */
  get ready() {
    return this.#ready;
  }

  get primary() {
    return this.#primary;
  }

  get linkCount() {
    return this.#links.size;
  }

  /** 注册一条底层链路；第一条链路自动成为主链路并启动握手。 */
  addLink(link) {
    if (this.#state !== "open") return () => {};
    if (!link || typeof link.send !== "function") {
      throw new TypeError("addLink requires a link");
    }
    if (this.#links.has(link)) return () => {};
    const offFrame = link.onFrame?.((frame) => this.#onData(frame, link));
    const offClose = link.onClose?.(() => this.removeLink(link));
    this.#links.set(link, { offFrame, offClose });
    if (!this.#primary) {
      this.#primary = link;
      this.#start();
    } else if (!this.#ready) {
      // 握手还没完成时 hello 可能只在旧链路上发过，新链路补发一次。
      this.#sendHello().catch((err) => {
        console.warn("[SecureLink] resend hello failed:", err);
      });
    }
    return () => this.removeLink(link);
  }

  removeLink(link) {
    const entry = this.#links.get(link);
    if (!entry) return;
    this.#links.delete(link);
    try {
      entry.offFrame?.();
      entry.offClose?.();
    } catch {
      // 链路可能已经关闭
    }
    if (this.#primary === link) {
      this.#primary = this.#links.keys().next().value ?? null;
    }
  }

  /** 切换出站主链路（入站不受影响）。 */
  setPrimary(link) {
    if (!this.#links.has(link)) throw new TypeError("setPrimary requires a registered link");
    this.#primary = link;
  }

  /** 兼容旧接口：替换全部链路为单条。 */
  replaceLink(link) {
    for (const existing of [...this.#links.keys()]) {
      if (existing !== link) this.removeLink(existing);
    }
    this.addLink(link);
    this.setPrimary(link);
  }

  /**
   * 发送一整帧。握手未完成时先排队；完成后经主链路加密发送。
   * 返回的 Promise 只表示"已交给链路"，与 PeerSession 的 ACK 无关。
   */
  send(frame) {
    if (this.#state !== "open") {
      return Promise.reject(new Error("secure link is closed"));
    }
    const bytes = frame instanceof Uint8Array
      ? frame.slice()
      : new Uint8Array(frame?.buffer ?? frame ?? 0);
    const run = this.#sendChain.then(() => this.#sendNow(bytes));
    this.#sendChain = run.catch(() => {});
    return run;
  }

  /** 用指定底层链路发送一整帧（仍使用当前会话密钥）。 */
  async sendThrough(link, frame) {
    if (!link) throw new TypeError("sendThrough requires a link");
    await this.waitReady();
    if (this.#state !== "open") throw new Error("secure link is closed");
    return link.send(await this.#seal(frame));
  }

  /** 外部直灌一帧（等价于从某条链路收到）。 */
  receive(frame, link = null) {
    this.#onData(frame, link);
  }

  /** 等待握手完成；会话关闭时 reject。 */
  waitReady() {
    if (this.#ready) return Promise.resolve();
    if (this.#closed) return Promise.reject(new Error("secure link is closed"));
    return this.#readyPromise;
  }

  onFrame(handler) {
    if (typeof handler !== "function") throw new TypeError("handler must be a function");
    this.#frameHandler = handler;
    return () => {
      if (this.#frameHandler === handler) this.#frameHandler = null;
    };
  }

  onClose(handler) {
    if (typeof handler !== "function") throw new TypeError("handler must be a function");
    this.#closeHandler = handler;
    return () => {
      if (this.#closeHandler === handler) this.#closeHandler = null;
    };
  }

  close(reason = "closed") {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#closed = true;
    if (this.#helloTimer) {
      clearInterval(this.#helloTimer);
      this.#helloTimer = null;
    }
    for (const entry of this.#links.values()) {
      try {
        entry.offFrame?.();
        entry.offClose?.();
      } catch {
        // ignore
      }
    }
    this.#links.clear();
    this.#outbox = [];
    this.#incoming = [];
    this.#ready = false;
    this.#key = null;
    this.#readyReject?.(new Error("secure link closed"));
    this.#readyReject = null;
    this.#local = null;
    this.#localPromise = null;
    this.#primary = null;
    const handler = this.#closeHandler;
    this.#closeHandler = null;
    handler?.(reason);
  }

  #start() {
    if (this.#helloTask) return;
    this.#helloTask = (async () => {
      try {
        await this.#ensureLocal();
        this.#helloAttempts = 1;
        await this.#sendHello();
        this.#startHelloLoop();
      } catch (err) {
        this.close(`handshake start failed: ${err?.message || err}`);
      } finally {
        this.#helloTask = null;
        this.#drainPendingHello();
      }
    })();
  }

  #drainPendingHello() {
    if (this.#closed || !this.#pendingHello) return;
    const frame = this.#pendingHello;
    this.#pendingHello = null;
    this.#handleHello(frame.frame, frame.link);
  }

  #startHelloLoop() {
    if (this.#helloTimer || !this.#helloInterval || this.#helloInterval <= 0) return;
    this.#helloTimer = setInterval(() => {
      if (this.#closed || this.#ready) return;
      this.#helloAttempts += 1;
      if (this.#helloAttempts > this.#helloRetries) {
        this.close("handshake timeout");
        return;
      }
      this.#sendHello().catch((err) => {
        console.warn("[SecureLink] hello retry failed:", err);
      });
    }, this.#helloInterval);
    this.#helloTimer.unref?.();
  }

  #ensureLocal() {
    if (this.#localPromise) return this.#localPromise;
    this.#localPromise = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        false,
        ["deriveBits"],
      );
      const publicKey = bytesToBase64(
        await crypto.subtle.exportKey("spki", pair.publicKey),
      );
      this.#local = {
        privateKey: pair.privateKey,
        publicKey,
        nonce: bytesToBase64(randomBytes(NONCE_BYTES)),
      };
      return this.#local;
    })();
    return this.#localPromise;
  }

  async #sendHello() {
    if (this.#state !== "open" || this.#ready) return;
    const link = this.#primary;
    if (!link) return;
    const local = await this.#ensureLocal();
    const hello = {
      type: "hello",
      from: this.#identity.userId,
      to: this.#remoteId,
      nonce: local.nonce,
      ephemeralPublicKey: local.publicKey,
    };
    hello.signature = await this.#identity.sign(helloPayload(hello));
    const json = encoder.encode(JSON.stringify(hello));
    const frame = new Uint8Array(1 + json.byteLength);
    frame[0] = KIND_HELLO;
    frame.set(json, 1);
    await link.send(frame);
  }

  #onData(frame, link = null) {
    if (this.#state !== "open") return;
    const bytes = frame instanceof Uint8Array
      ? frame.slice()
      : new Uint8Array(frame?.buffer ?? frame ?? 0);
    if (bytes.byteLength === 0) return;

    if (bytes[0] === KIND_HELLO) {
      this.#handleHello(bytes, link);
      return;
    }
    if (bytes[0] !== KIND_SEALED) return;

    if (!this.#ready) {
      if (this.#incoming.length >= MAX_BUFFERED_FRAMES) {
        this.close("handshake buffer overflow");
        return;
      }
      this.#incoming.push(bytes);
      return;
    }
    this.#enqueueOpen(bytes);
  }

  #handleHello(frame, link = null) {
    if (this.#closed) return;
    // 上一个 hello 还在处理时先记住最新的一帧；处理完成后跟进。
    if (this.#helloTask) {
      this.#pendingHello = { frame, link };
      return;
    }
    this.#helloTask = this.#acceptHello(frame, link)
      .catch((err) => {
        // 无效 hello 不关闭链路：中继可以借此 DoS，但不应让正常握手被踢掉。
        console.warn("[SecureLink] invalid hello:", err?.message || err);
      })
      .finally(() => {
        this.#helloTask = null;
        this.#drainPendingHello();
      });
  }

  async #acceptHello(frame, link = null) {
    if (this.#closed) return;

    let hello;
    try {
      hello = JSON.parse(decoder.decode(frame.subarray(1)));
    } catch {
      throw new Error("hello is not valid JSON");
    }
    if (
      hello?.type !== "hello" ||
      hello.from !== this.#remoteId ||
      hello.to !== this.#identity.userId ||
      typeof hello.nonce !== "string" ||
      typeof hello.ephemeralPublicKey !== "string" ||
      typeof hello.signature !== "string"
    ) {
      throw new Error("hello does not match this session");
    }

    // 对端重发同一个 hello（还没收到我们的应答）是正常重试，直接忽略。
    if (this.#remote && hello.ephemeralPublicKey === this.#remote.ephemeralPublicKey) {
      return;
    }
    // 出现过的临时公钥不允许再次使用：中继重放旧 hello 无法打断新握手。
    if (this.#isReplayedHello?.(hello.ephemeralPublicKey)) {
      throw new Error("replayed hello rejected");
    }

    const publicKey = await this.#resolvePublicKey(this.#remoteId);
    if (typeof publicKey !== "string" || !publicKey) {
      throw new Error("remote public key is unavailable");
    }
    if ((await getHash(publicKey)) !== this.#remoteId) {
      throw new Error("remote public key does not match its userId");
    }
    if (!(await verifySignature(publicKey, helloPayload(hello), hello.signature))) {
      throw new Error("hello signature is invalid");
    }

    // 密钥轮换（对端重建了会话）：以全新临时密钥重新开局并发送我们自己的
    // hello，让对端的新 SecureLink 也能完成对称握手——否则对端会永远等
    // 不到我们的应答。
    const rotated = Boolean(this.#remote);

    if (rotated) {
      this.#local = null;
      this.#localPromise = null;
    }
    const local = await this.#ensureLocal();
    const key = await this.#deriveKey(local, hello);
    if (this.#closed) return;

    this.#remote = hello;
    this.#key = key;
    this.#ready = true;
    this.#readyResolve?.();
    this.#readyResolve = null;
    if (this.#helloTimer) {
      clearInterval(this.#helloTimer);
      this.#helloTimer = null;
    }

    // 对端从哪条链路敲门，就从哪条链路回话。
    if (link && this.#links.has(link)) this.#primary = link;

    if (rotated) {
      // 旧序号空间的出站帧全部作废（上层会同步 resync 会话）。
      this.#outbox = [];
      this.#sendChain = Promise.resolve();
      // 先把新 hello 发给对端，再通知上层 resync。
      await this.#sendHelloNow();
      this.#onHandshake?.({ rotated: true, ephemeralPublicKey: hello.ephemeralPublicKey });
    } else {
      this.#onHandshake?.({ rotated: false, ephemeralPublicKey: hello.ephemeralPublicKey });

      // 先排空握手期间积压的帧，再处理已到达的密文，顺序与发送端一致。
      const flush = this.#sendChain.then(() => this.#flushOutbox());
      this.#sendChain = flush.catch(() => {});
      await flush;

      const buffered = this.#incoming;
      this.#incoming = [];
      for (const pending of buffered) this.#enqueueOpen(pending);
    }
  }

  /** 绕过 #ready 门限直接发送当前临时密钥的 hello（轮换应答专用）。 */
  async #sendHelloNow() {
    if (this.#state !== "open") return;
    const link = this.#primary;
    if (!link) return;
    const local = await this.#ensureLocal();
    const hello = {
      type: "hello",
      from: this.#identity.userId,
      to: this.#remoteId,
      nonce: local.nonce,
      ephemeralPublicKey: local.publicKey,
    };
    hello.signature = await this.#identity.sign(helloPayload(hello));
    const json = encoder.encode(JSON.stringify(hello));
    const frame = new Uint8Array(1 + json.byteLength);
    frame[0] = KIND_HELLO;
    frame.set(json, 1);
    await link.send(frame);
  }

  async #deriveKey(local, hello) {
    const remotePublicKey = await crypto.subtle.importKey(
      "spki",
      base64ToBytes(hello.ephemeralPublicKey),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "ECDH", public: remotePublicKey },
      local.privateKey,
      256,
    );
    const hkdfKey = await crypto.subtle.importKey("raw", bits, "HKDF", false, [
      "deriveKey",
    ]);

    // 双方按 userId 字典序取 nonce / 临时公钥，保证 salt、info 一致。
    const localFirst = this.#identity.userId < this.#remoteId;
    const firstNonce = localFirst ? local.nonce : hello.nonce;
    const secondNonce = localFirst ? hello.nonce : local.nonce;
    const firstEphemeral = localFirst
      ? local.publicKey
      : hello.ephemeralPublicKey;
    const secondEphemeral = localFirst
      ? hello.ephemeralPublicKey
      : local.publicKey;

    return crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: concatBytes(base64ToBytes(firstNonce), base64ToBytes(secondNonce)),
        info: encoder.encode(`${INFO}|${firstEphemeral}|${secondEphemeral}`),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }

  async #sendNow(frame) {
    if (this.#state !== "open") throw new Error("secure link is closed");
    if (!this.#ready) {
      if (this.#outbox.length >= MAX_BUFFERED_FRAMES) {
        // 显式失败：调用方（PeerSession 重传）能感知并按错误处理。
        throw new Error("secure link handshake outbox overflow");
      }
      this.#outbox.push(frame);
      return;
    }
    await this.#primarySend(await this.#seal(frame));
  }

  async #primarySend(sealed) {
    if (!this.#primary) throw new Error("secure link has no primary link");
    await this.#primary.send(sealed);
  }

  async #flushOutbox() {
    const pending = this.#outbox;
    this.#outbox = [];
    for (const frame of pending) {
      if (this.#state !== "open") return;
      await this.#primarySend(await this.#seal(frame));
    }
  }

  async #seal(frame) {
    const iv = randomBytes(IV_BYTES);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      this.#key,
      frame,
    );
    const out = new Uint8Array(1 + IV_BYTES + ciphertext.byteLength);
    out[0] = KIND_SEALED;
    out.set(iv, 1);
    out.set(new Uint8Array(ciphertext), 1 + IV_BYTES);
    return out;
  }

  #enqueueOpen(frame) {
    const run = this.#receiveChain
      .then(() => this.#openAndDeliver(frame))
      .catch((err) => {
        console.warn("[SecureLink] open failed:", err?.message || err);
        this.#recordOpenFailure();
      });
    this.#receiveChain = run;
  }

  async #openAndDeliver(frame) {
    if (this.#state !== "open") return;
    if (frame.byteLength <= 1 + IV_BYTES) throw new Error("sealed frame is too short");
    const iv = frame.subarray(1, 1 + IV_BYTES);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      this.#key,
      frame.subarray(1 + IV_BYTES),
    );
    this.#openFailures = 0;
    this.#frameHandler?.(new Uint8Array(plaintext));
  }

  /** 解密失败计数由 #receiveChain 的 catch 处理，这里只做集中判定。 */
  #recordOpenFailure() {
    this.#openFailures += 1;
    if (this.#openFailures >= MAX_OPEN_FAILURES) {
      this.close("too many invalid frames");
    }
  }
}
