const compare = (a, b) => {
  const timeA = Date.parse(a.updatedAt);
  const timeB = Date.parse(b.updatedAt);
  if (timeA !== timeB) return timeB - timeA;
  return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0;
};

export const isShareFresh = (record, ttl, now = Date.now()) => {
  if (!ttl) return true;
  const cachedAt = Date.parse(record.cachedAt ?? record.updatedAt);
  return Number.isFinite(cachedAt) && now - cachedAt <= ttl;
};

export const mergeSharedRecords = ({
  local = [],
  shared = [],
  limit = 20,
  matches = () => true,
} = {}) => {
  const seen = new Set();
  return [...local, ...shared]
    .filter((record) => {
      if (!matches(record)) return false;
      const key = `${record.authorId}:${record.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(compare)
    .slice(0, limit);
};
