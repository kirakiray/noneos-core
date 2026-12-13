import test from "node:test";
import assert from "node:assert/strict";

import { WebSocketTransport } from "../../nos/peer/protocol/transport.js";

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

test("RelayMux routes frames by from/to and rejects foreign frames", async () => {
  const { RelayMux } = await import("../../nos/peer/protocol/mux.js");
  const { encodeMuxFrame } = await import("../../nos/peer/protocol/mux.js");

  const makeTransportPair = () => {
    const a = { handler: null, peer: null, onMessage: (h) => { a.handler = h; return () => {}; }, onClose: null, onText: () => () => {}, send: async (data) => a.peer?.handler?.(data), close: () => {}, state: "open" };
    const b = { handler: null, peer: null, onMessage: (h) => { b.handler = h; return () => {}; }, onClose: null, onText: () => () => {}, send: async (data) => b.peer?.handler?.(data), close: () => {}, state: "open" };
    a.peer = b;
    b.peer = a;
    return [a, b];
  };

  const [ta, tb] = makeTransportPair();
  const muxA = new RelayMux({ transport: ta, localId: "alice" });
  const muxB = new RelayMux({ transport: tb, localId: "bob" });

  const atB = [];
  muxB.onLink((link) => link.onFrame((frame) => atB.push(new TextDecoder().decode(frame))));
  const linkA = muxA.link("bob");
  await linkA.send(new TextEncoder().encode("hello-bob"));
  assert.deepEqual(atB, ["hello-bob"]);

  // 发给别人的帧不被接收。
  await muxA.send("carol", new TextEncoder().encode("for-carol"));
  assert.deepEqual(atB, ["hello-bob"]);
});
