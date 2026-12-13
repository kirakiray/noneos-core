/**
 * FakeRelay：内存中的中继服务（供 Node 测试使用）。
 *
 * 实现 nos/peer 依赖的最小中继协议：
 * - 文本控制帧：challenge/auth、pubkey 查询、服务注册与发现
 * - 二进制 mux 帧：按信封里的 to 字段路由到目标客户端
 *
 * 与 PeerCore 的对接方式：core 通过 createTransport 注入
 * relay.createTransport()；身份用 relay.registerIdentity(identity) 预注册。
 * 传输对象用闭包实现（跨类访问私有字段是语法错误，这里刻意不用 class）。
 */
import { decodeMuxFrame } from "../../../nos/peer/protocol/mux.js";

export const createFakeRelay = ({ url = "ws://fake-relay.test" } = {}) => {
  const clients = new Set();
  const byUser = new Map();
  const publicKeys = new Map();
  const services = new Map();

  const deliverText = (transport, message) => {
    const text = typeof message === "string" ? message : JSON.stringify(message);
    for (const handler of transport.textHandlers) {
      try {
        handler(text);
      } catch (err) {
        console.error("[FakeRelay] text handler failed:", err);
      }
    }
  };

  const handleText = (transport, text) => {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }

    if (message.type === "auth") {
      // 测试中不校验签名本身（协议一致性由 Rust 集成测试保证）。
      transport.userId = message.userId;
      byUser.set(message.userId, transport);
      deliverText(transport, { type: "ready" });
      return;
    }

    if (message.type === "lookup") {
      const publicKey = publicKeys.get(message.userId);
      if (publicKey) {
        deliverText(transport, {
          type: "pubkey",
          requestId: message.requestId,
          userId: message.userId,
          publicKey,
        });
      } else {
        deliverText(transport, {
          type: "pubkey-error",
          requestId: message.requestId,
          userId: message.userId,
          message: "unknown user",
        });
      }
      return;
    }

    if (message.type === "service-register") {
      for (const appId of message.appIds || []) {
        if (!services.has(appId)) services.set(appId, new Set());
        services.get(appId).add(transport.userId);
      }
      deliverText(transport, { type: "services-ok", requestId: message.requestId });
      return;
    }

    if (message.type === "service-lookup") {
      const users = [...(services.get(message.appId) ?? [])]
        .filter((id) => id !== transport.userId)
        .slice(0, message.limit ?? 10);
      deliverText(transport, {
        type: "services",
        requestId: message.requestId,
        appId: message.appId,
        userIds: users,
      });
    }
  };

  const routeBinary = (source, view) => {
    let envelope;
    try {
      envelope = decodeMuxFrame(view);
    } catch {
      return;
    }
    const target = byUser.get(envelope.to);
    if (target && target !== source && target.state === "open") {
      // 与真实 WS 一样传递拷贝，避免共享 buffer。
      target.messageHandler?.(view.slice());
    }
  };

  const createTransport = () => {
    const transport = {
      url,
      userId: null,
      state: "connecting",
      messageHandler: null,
      textHandlers: new Set(),
      closeHandlers: new Set(),
      connect() {
        transport.state = "open";
        clients.add(transport);
        // 用宏任务投递 challenge：调用方 await connect() 恢复并注册
        // onText 之后才会收到（与真实 WS 的 onopen → challenge 时序一致）。
        setTimeout(() => {
          deliverText(transport, {
            type: "challenge",
            challenge: "fake-challenge-" + Math.random().toString(36).slice(2),
          });
        }, 0);
        return Promise.resolve(transport);
      },
      onMessage(handler) {
        transport.messageHandler = handler;
        return () => {
          if (transport.messageHandler === handler) transport.messageHandler = null;
        };
      },
      onText(handler) {
        transport.textHandlers.add(handler);
        return () => transport.textHandlers.delete(handler);
      },
      onClose(handler) {
        transport.closeHandlers.add(handler);
        return () => transport.closeHandlers.delete(handler);
      },
      async send(data) {
        if (transport.state !== "open") throw new Error("fake transport is not open");
        if (typeof data === "string") {
          handleText(transport, data);
          return;
        }
        routeBinary(transport, data instanceof Uint8Array ? data : new Uint8Array(data));
      },
      close() {
        if (transport.state === "closed") return;
        transport.state = "closed";
        clients.delete(transport);
        if (transport.userId) byUser.delete(transport.userId);
        for (const handler of [...transport.closeHandlers]) {
          try {
            handler();
          } catch {
            // ignore
          }
        }
      },
    };
    return transport;
  };

  return {
    url,
    createTransport,
    registerIdentity: (identity) => {
      publicKeys.set(identity.userId, identity.publicKey);
    },
    /** 直接以指定用户身份注入一条二进制帧（模拟异常帧用）。 */
    injectBinary: (userId, data) => {
      const target = byUser.get(userId);
      if (target) target.messageHandler?.(data.slice());
    },
    get connections() {
      return [...clients];
    },
    get servicesSnapshot() {
      return new Map(services);
    },
    get clientCount() {
      return clients.size;
    },
  };
};
