/**
 * 内存键值存储：模拟 nos/storage 的最小接口（供 Node 测试注入）。
 */
export class MemoryStorage {
  #map = new Map();

  async getItem(key) {
    return this.#map.get(key) ?? null;
  }

  async setItem(key, value) {
    this.#map.set(key, structuredClone(value));
  }

  async removeItem(key) {
    this.#map.delete(key);
  }

  // 模拟 IndexedDB 键游标：按字典序，并支持 start 前缀起点。
  async *keys({ start } = {}) {
    for (const key of [...this.#map.keys()].sort()) {
      if (start !== undefined && key < start) continue;
      yield key;
    }
  }
}

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询等待谓词成立（支持异步谓词）；Node 测试里的惯用法。 */
export const waitFor = async (predicate, timeout = 2000) => {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - startedAt > timeout) throw new Error("waitFor timeout");
    await delay(5);
  }
};
