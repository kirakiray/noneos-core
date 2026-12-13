/**
 * Store 记录的公共工具（Stage 5）
 *
 * 写入方（put/delete）、验证方（verifyRecord）、排序与分页必须共用同一套
 * 时间/版本规则，否则会出现"签的时候带 version、验的时候不带"这类静默不一致。
 */

/** 记录 updatedAt 允许超前本地时钟的最大值（容忍作者设备时钟偏差）。 */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

export const parseTime = (value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export const recordTime = (record) => parseTime(record?.updatedAt);

/**
 * updatedAt 必须是可解析时间，且不能比本地时钟超前太多。
 * 非法或远未来的时间会让排序和游标分页失去意义，必须在上游丢弃。
 */
export const isValidRecordTime = (record, now = Date.now()) => {
  const time = recordTime(record);
  return time !== null && time <= now + MAX_FUTURE_SKEW_MS;
};

/** 记录版本：新记录从 1 递增；没有 version 的历史记录视为 0。 */
export const versionOf = (record) =>
  Number.isInteger(record?.version) && record.version > 0 ? record.version : 0;

/**
 * 新鲜度比较：版本优先，其次 updatedAt。
 * 返回正数表示 a 比 b 新，返回 0 表示无法区分（用作去重/防回滚依据）。
 */
export const compareFreshness = (a, b) => {
  const versionDiff = versionOf(a) - versionOf(b);
  if (versionDiff !== 0) return versionDiff;
  const timeA = recordTime(a);
  const timeB = recordTime(b);
  if (timeA === timeB) return 0;
  return (timeA ?? Number.NEGATIVE_INFINITY) - (timeB ?? Number.NEGATIVE_INFINITY);
};

/** 列表排序：updatedAt DESC, id DESC；时间非法的记录排到最后且不抛错。 */
export const compareRecords = (a, b) => {
  const timeA = recordTime(a);
  const timeB = recordTime(b);
  if (timeA !== null && timeB !== null) {
    if (timeA !== timeB) return timeB - timeA;
  } else if (timeA === null && timeB !== null) {
    return 1;
  } else if (timeA !== null && timeB === null) {
    return -1;
  }
  return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0;
};

/**
 * 签名覆盖的字段。新记录带 version；历史记录没有 version 时保持原有签名兼容。
 */
export const recordPayload = (record) => {
  const payload = {
    appId: record.appId,
    collection: record.collection,
    id: record.id,
    authorId: record.authorId,
    publicKey: record.publicKey,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    payload: record.payload,
  };
  if (versionOf(record) > 0) payload.version = record.version;
  // 只给 tombstone 加删除标记；普通记录的签名保持向后兼容。
  if (record.deleted) payload.deleted = true;
  return JSON.stringify(payload);
};
