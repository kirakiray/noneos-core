import test from "node:test";
import assert from "node:assert/strict";

import { WebSocketTransport } from "../../nos/old-peer/relay/websocket-transport.js";

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.binaryType = "";
    this.onopen = null;
    this.onerror = null;
    this.onclose = null;
    this.onmessage = null;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() { this.onclose?.(); }
  open() { this.onopen?.(); }
}

test("WebSocketTransport notifies every close subscriber", async () => {
  FakeWebSocket.instances = [];
  const transport = new WebSocketTransport("ws://relay.test", {
    WebSocketImpl: FakeWebSocket,
  });
  const connecting = transport.connect();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  await connecting;
  let first = 0;
  let second = 0;

  transport.onClose(() => first++);
  transport.onClose(() => second++);
  socket.close();

  assert.equal(first, 1);
  assert.equal(second, 1);
  assert.equal(transport.state, "closed");
});

test("WebSocketTransport can unsubscribe a close handler", async () => {
  FakeWebSocket.instances = [];
  const transport = new WebSocketTransport("ws://relay.test", {
    WebSocketImpl: FakeWebSocket,
  });
  const connecting = transport.connect();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  await connecting;
  let calls = 0;
  const off = transport.onClose(() => calls++);
  off();
  socket.close();
  assert.equal(calls, 0);
});
