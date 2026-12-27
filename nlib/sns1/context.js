import { cursorOfRecord, normalizeLimit } from "./normalize.js";

export const createContext = (owner, appId, service) => ({
  owner,
  appId,
  service,
  get store() {
    return service.store;
  },
  collection(name) {
    return service.store.collection(name);
  },
});

export const readLocalPage = async (
  ctx,
  collectionName,
  { limit = 20, cursor = null } = {},
) => {
  const pageSize = normalizeLimit(limit);
  const records = await ctx.collection(collectionName).listLocal({
    limit: pageSize,
    cursor,
  });
  return {
    records,
    nextCursor: records.length >= pageSize
      ? cursorOfRecord(records.at(-1))
      : null,
  };
};
