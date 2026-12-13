// 签名包/哈希清单的收录规则：纯文档（*.md）与组件测试（*.sb.html）不参与运行时，
// 不进入 nos.tgz / nos.json / nos-lib.json，减少安装体积与校验面。
// nos/old-peer 是 5.0 历史参照实现，不进入运行时包。
export const shouldIncludeInPack = (relativePath) => {
  const normalized = String(relativePath).replace(/\\/g, "/");
  if (normalized.startsWith("old-peer/") || normalized.startsWith("nos/old-peer/")) {
    return false;
  }
  return !/(^|\/)(?:[^/]+\.md|[^/]+\.sb\.html)$/i.test(normalized);
};
