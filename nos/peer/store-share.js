import {
  compareFreshness,
  compareRecords,
} from "./store-record.js";

/**
 * 合并本地记录与转发缓存。
 * 同一 authorId:id 只保留更新的一份（版本优先），再按 updatedAt 倒序截断。
 */
export const mergeSharedRecords = ({
  local = [],
  shared = [],
  limit = 20,
  matches = () => true,
} = {}) => {
  const byKey = new Map();
  for (const record of [...local, ...shared]) {
    if (!record || !matches(record)) continue;
    const key = `${record.authorId}:${record.id}`;
    const existing = byKey.get(key);
    if (!existing || compareFreshness(record, existing) > 0) {
      byKey.set(key, record);
    }
  }
  return [...byKey.values()].sort(compareRecords).slice(0, limit);
};
