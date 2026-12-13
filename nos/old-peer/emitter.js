/**
 * 轻量事件发射器
 *
 * 不依赖 DOM EventTarget，浏览器与 Node 测试共用。
 * 单个 handler 抛错不会阻断其他订阅者。
 */
export class Emitter {
  #listeners = new Map();

  on(type, handler) {
    if (typeof type !== "string" || !type) {
      throw new TypeError("event type must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new TypeError("event handler must be a function");
    }
    let listeners = this.#listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add(handler);
    return () => this.off(type, handler);
  }

  once(type, handler) {
    const unsubscribe = this.on(type, (payload) => {
      unsubscribe();
      handler(payload);
    });
    return unsubscribe;
  }

  off(type, handler) {
    const listeners = this.#listeners.get(type);
    if (!listeners) return false;
    const removed = listeners.delete(handler);
    if (listeners.size === 0) this.#listeners.delete(type);
    return removed;
  }

  emit(type, payload) {
    const listeners = this.#listeners.get(type);
    if (!listeners || listeners.size === 0) return;
    for (const handler of [...listeners]) {
      try {
        handler(payload);
      } catch (err) {
        console.error(`[Emitter] "${type}" handler failed:`, err);
      }
    }
  }

  clear(type) {
    if (type === undefined) this.#listeners.clear();
    else this.#listeners.delete(type);
  }
}
