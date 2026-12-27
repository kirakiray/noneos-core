export const uniqueSuffix = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** 接受 Promise 或返回 Promise 的函数，判断是否按预期 reject。 */
export const rejectsWith = async (task, pattern) => {
  try {
    await (typeof task === "function" ? task() : task);
    return false;
  } catch (error) {
    return pattern.test(error?.message || String(error));
  }
};

export const setSame = (left, right) => {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
};
