/**
 * SharedWorker 入口（账号级）。
 *
 * 同一账号的所有标签页共享一个 Worker、一份身份、一份会话状态；
 * Worker 内部维护多条 Relay 连接与每个 peer 一个 PeerSession。
 * 业务逻辑全部在 PeerCore；本文件只做端口与生命周期的粘合。
 */
import { PeerCore } from "./core.js";

let core = null;

self.onconnect = (event) => {
  const port = event.ports[0];
  port.start();

  port.onmessage = async (messageEvent) => {
    const message = messageEvent.data;
    if (!message || typeof message !== "object") return;

    if (message.type === "connect") {
      try {
        core ??= new PeerCore({ account: message.account });
        const result = await core.connectPort(port, message);
        port.postMessage({ type: "response", id: message.id, result });
      } catch (err) {
        port.postMessage({
          type: "response",
          id: message.id,
          error: err?.message || String(err),
        });
      }
      return;
    }

    if (!core) {
      port.postMessage({
        type: "response",
        id: message.id,
        error: "core is not connected",
      });
      return;
    }
    core.handlePortMessage(port, message);
  };
};
