/**
 * leader 标签页内的 RTC 运行时（leader 标签页）
 *
 * - 每个 peer 一个 RTCPeerConnection
 * - 单条 reliable ordered DataChannel 承载 PeerSession 帧
 * - 信令通过 hub 的控制通道（PeerSession control prefix）转发
 * - 默认使用 Google / Cloudflare STUN；直连失败由 hub 留在 WS
 */
export const DEFAULT_ICE_SERVERS = Object.freeze([
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
]);

export const DEFAULT_RTC_CONFIG = Object.freeze({
  iceServers: DEFAULT_ICE_SERVERS,
});

// RTC 链路层分片信封：DataChannel 单条消息上限由 SCTP 协商决定，
// 当整帧超过上限时切成小消息，收到后再还原成同一个帧交给 SecureLink。
// magic 0xF1 不会与 SecureLink 帧首字节（kind 0/1）冲突。
const FRAGMENT_MAGIC = 0xf1;
const FRAGMENT_VERSION = 1;
const FRAGMENT_HEADER_BYTES = 14; // magic1 + version1 + id4 + index4 + total4
const FALLBACK_MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_NEGOTIATED_MESSAGE_BYTES = 256 * 1024;
const MAX_FRAGMENT_CHUNKS = 4096;
const MAX_REASSEMBLY_BYTES = 2 * 1024 * 1024;
const MAX_REASSEMBLY_TRANSFERS = 8;
const REASSEMBLY_TTL_MS = 10000;

export class RtcLeader {
  #localId;
  #send;
  #RTCPeerConnectionImpl;
  #rtcConfig;
  #peers = new Map();
  #closed = false;

  constructor({
    localId,
    send,
    RTCPeerConnectionImpl = globalThis.RTCPeerConnection,
    rtcConfig = DEFAULT_RTC_CONFIG,
  }) {
    if (!localId) throw new TypeError("RtcLeader requires localId");
    if (typeof send !== "function") throw new TypeError("RtcLeader requires send()");
    this.#localId = localId;
    this.#send = send;
    this.#RTCPeerConnectionImpl = RTCPeerConnectionImpl;
    this.#rtcConfig = rtcConfig;
  }

  get supported() {
    return typeof this.#RTCPeerConnectionImpl === "function";
  }

  open(peerId) {
    if (this.#closed || !this.supported) return null;
    return this.#ensurePeer(peerId);
  }

  handleSignal(peerId, signal) {
    if (this.#closed || !this.supported) return;
    const peer = this.#ensurePeer(peerId);
    this.#handleSignal(peerId, peer, signal);
  }

  sendFrame(peerId, frame) {
    const peer = this.#peers.get(peerId);
    if (!peer?.channel || peer.channel.readyState !== "open") {
      throw new Error(`RTC channel is not open for ${peerId}`);
    }
    this.#sendChannelFrame(peer, frame);
  }

  closePeer(peerId) {
    const peer = this.#peers.get(peerId);
    if (!peer) return;
    this.#peers.delete(peerId);
    try {
      peer.channel?.close();
    } catch {}
    try {
      peer.pc.close();
    } catch {}
    this.#send({ type: "rtc-state", peerId, state: "closed" });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const peerId of [...this.#peers.keys()]) this.closePeer(peerId);
  }

  #ensurePeer(peerId) {
    let peer = this.#peers.get(peerId);
    if (peer) return peer;

    const pc = new this.#RTCPeerConnectionImpl(this.#rtcConfig);
    peer = {
      pc,
      channel: null,
      initiator: this.#localId < peerId,
      pendingCandidates: [],
      frameSeq: 0,
      reassembly: new Map(),
      remoteSet: false,
      connectedSent: false,
    };
    this.#peers.set(peerId, peer);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.#send({
          type: "rtc-signal",
          peerId,
          signal: { kind: "ice", candidate: event.candidate.toJSON?.() ?? event.candidate },
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
        // 删除失败的 pc，下一次 rtc-open 会创建全新连接，而不是复用死连接。
        this.closePeer(peerId);
      }
    };

    if (peer.initiator) {
      this.#attachChannel(peerId, peer, pc.createDataChannel("peer", { ordered: true }));
      this.#createOffer(peerId, peer);
    }

    pc.ondatachannel = (event) => {
      this.#attachChannel(peerId, peer, event.channel);
    };

    return peer;
  }

  #attachChannel(peerId, peer, channel) {
    if (peer.channel) return;
    peer.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.onopen = () => {
      if (!peer.connectedSent) {
        peer.connectedSent = true;
        this.#send({ type: "rtc-state", peerId, state: "connected" });
      }
    };
    channel.onclose = () => {
      this.closePeer(peerId);
    };
    channel.onmessage = (event) => {
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        this.#handleChannelMessage(peerId, peer, new Uint8Array(data));
      } else if (data instanceof Uint8Array) {
        this.#handleChannelMessage(peerId, peer, data);
      }
    };
  }

  #maxMessageBytes(peer) {
    const negotiated = Number(peer.pc?.sctp?.maxMessageSize);
    if (
      Number.isFinite(negotiated)
      && negotiated > FRAGMENT_HEADER_BYTES + 256
    ) {
      return Math.min(Math.floor(negotiated), MAX_NEGOTIATED_MESSAGE_BYTES);
    }
    return FALLBACK_MAX_MESSAGE_BYTES;
  }

  #sendChannelFrame(peer, frame) {
    const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    const limit = this.#maxMessageBytes(peer);
    if (bytes.byteLength <= limit) {
      peer.channel.send(bytes);
      return;
    }
    if (bytes.byteLength > MAX_REASSEMBLY_BYTES) {
      throw new Error(`RTC frame exceeds ${MAX_REASSEMBLY_BYTES} bytes`);
    }
    const payloadSize = Math.max(1, limit - FRAGMENT_HEADER_BYTES);
    const total = Math.ceil(bytes.byteLength / payloadSize);
    if (total > MAX_FRAGMENT_CHUNKS) {
      throw new Error("RTC frame requires too many fragments");
    }
    peer.frameSeq = (peer.frameSeq + 1) >>> 0;
    if (peer.frameSeq === 0) peer.frameSeq = 1;
    const transferId = peer.frameSeq;
    for (let index = 0; index < total; index++) {
      const start = index * payloadSize;
      const end = Math.min(bytes.byteLength, start + payloadSize);
      const out = new Uint8Array(FRAGMENT_HEADER_BYTES + (end - start));
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      out[0] = FRAGMENT_MAGIC;
      out[1] = FRAGMENT_VERSION;
      view.setUint32(2, transferId);
      view.setUint32(6, index);
      view.setUint32(10, total);
      out.set(bytes.subarray(start, end), FRAGMENT_HEADER_BYTES);
      peer.channel.send(out);
    }
  }

  #handleChannelMessage(peerId, peer, raw) {
    if (raw.byteLength >= FRAGMENT_HEADER_BYTES && raw[0] === FRAGMENT_MAGIC) {
      this.#handleFragment(peerId, peer, raw);
      return;
    }
    this.#send({ type: "rtc-frame", peerId, frame: raw.slice() });
  }

  #handleFragment(peerId, peer, raw) {
    if (raw[1] !== FRAGMENT_VERSION) return;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const id = view.getUint32(2);
    const index = view.getUint32(6);
    const total = view.getUint32(10);
    if (total === 0 || total > MAX_FRAGMENT_CHUNKS || index >= total) return;
    const payload = raw.slice(FRAGMENT_HEADER_BYTES);
    if (payload.byteLength === 0) return;
    const now = Date.now();
    const reassembly = peer.reassembly;
    for (const [key, item] of reassembly) {
      if (now - item.updatedAt > REASSEMBLY_TTL_MS) reassembly.delete(key);
    }
    let fragment = reassembly.get(id);
    if (!fragment) {
      if (reassembly.size >= MAX_REASSEMBLY_TRANSFERS) return;
      fragment = {
        total,
        chunks: new Array(total),
        received: 0,
        bytes: 0,
        updatedAt: now,
      };
      reassembly.set(id, fragment);
    }
    if (fragment.total !== total) {
      reassembly.delete(id);
      return;
    }
    if (fragment.chunks[index]) return;
    fragment.chunks[index] = payload;
    fragment.received += 1;
    fragment.bytes += payload.byteLength;
    fragment.updatedAt = now;
    if (fragment.bytes > MAX_REASSEMBLY_BYTES) {
      reassembly.delete(id);
      return;
    }
    if (fragment.received !== fragment.total) return;
    const out = new Uint8Array(fragment.bytes);
    let offset = 0;
    for (let i = 0; i < total; i++) {
      const chunk = fragment.chunks[i];
      if (!chunk) {
        reassembly.delete(id);
        return;
      }
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    reassembly.delete(id);
    this.#send({ type: "rtc-frame", peerId, frame: out });
  }

  async #createOffer(peerId, peer) {
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      this.#send({
        type: "rtc-signal",
        peerId,
        signal: {
          kind: "offer",
          sdp: peer.pc.localDescription?.toJSON?.() ?? peer.pc.localDescription,
        },
      });
    } catch (err) {
      console.warn("[RtcLeader] createOffer failed:", err);
      this.closePeer(peerId);
    }
  }

  async #handleSignal(peerId, peer, signal) {
    if (!signal || typeof signal !== "object") return;
    try {
      if (signal.kind === "offer") {
        await peer.pc.setRemoteDescription(signal.sdp);
        peer.remoteSet = true;
        await this.#flushCandidates(peer);
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        this.#send({
          type: "rtc-signal",
          peerId,
          signal: {
            kind: "answer",
            sdp: peer.pc.localDescription?.toJSON?.() ?? peer.pc.localDescription,
          },
        });
      } else if (signal.kind === "answer") {
        await peer.pc.setRemoteDescription(signal.sdp);
        peer.remoteSet = true;
        await this.#flushCandidates(peer);
      } else if (signal.kind === "ice") {
        if (!peer.remoteSet) {
          peer.pendingCandidates.push(signal.candidate);
        } else {
          await peer.pc.addIceCandidate(signal.candidate);
        }
      }
    } catch (err) {
      console.warn("[RtcLeader] signal handling failed:", err);
      this.closePeer(peerId);
    }
  }

  async #flushCandidates(peer) {
    for (const candidate of peer.pendingCandidates.splice(0)) {
      await peer.pc.addIceCandidate(candidate);
    }
  }
}
