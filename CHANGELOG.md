# Changelog

本项目的主要变更记录。版本号遵循语义化版本。

## [Unreleased]

### Changed

- **`nos-lib` 更名为 `nlib`（破坏性变更）**：目录、虚拟 URL 前缀 `/nlib/`、官方 CDN 路径、OPFS 缓存路径、构建脚本与文档全部切换；不保留 `/nos-lib/` 兼容别名。
- **`nlib` 分包签名校验**：移除全局签名清单，改为每个顶层包目录自带 `nlib/<pkg>/nos-pkg.json`（逐文件 SHA-256 + 根密钥签名 + 按包单调版本）。Service Worker 只加载当前请求所属包的清单（按包缓存于 OPFS `nlib/.manifests/`），校验通过后才写该包缓存；版本升高只清空该包缓存目录。
- **构建**：`build:hashes` 按顶层包分别计算哈希、逐包签发并校验 `nos-pkg.json`；签发为增量模式，文件清单未变且现有签名仍由当前 active 密钥有效签发的包沿用原清单，不更新 `version`/`signTime`，只重签变化或密钥轮换后的包。
- **`nlib/sns1` 模块拆分**：`index.js` 收敛为 `Sns` 门面，常量、校验、上下文、记录解码、资料、博客、关注、点赞与信息流拆分到独立内部模块，公开 API 与导出保持不变。
- **官网双语目录**：根 `index.html` 改为语言入口（按 `localStorage.lang`/浏览器语言跳转 `/cn/` 或 `/en/`）；首页拆分为 `cn/index.html`、`en/index.html`，样式与脚本提取到 `home/` 共用。`showcase/` 拆分为 `cn/`、`en/` 双语页面与 `shared/` 共用资源，并提供顶部语言切换。

## [5.0.0] - 2026-11-15

### Removed

- **旧用户互联**：移除 `nos/user`、`nos/publish`、`server/handshake`、`server/client` 及对应用例，替换为 `nos/peer` + `server/relay`。
- **管理端**：删除已废弃的 `get_traffic_history` admin 命令及其流量历史页面、客户端方法与测试引用。
- **`connect()`**：删除旧版「第二参传数字作为重试次数」的兼容写法，只接受 `{ retries, auto }`。
- **`nos-tool/studio`**：移除 OFA Studio 工具及入口。
- **`nos/hybrid-data`**：移除实验性混合数据模块。
- **`docs/`**：移除多语言文档站点及其构建产物。
- **旧 URL 前缀兼容**：移除 `/ncomp/`、`/nos-tool/_install/`、`/nos-tool/comps/`、`/nos/locale-text/`、`/nos/n-icon/` 的 SW 归一化与托管层 301（`_redirects` 已删除）。
- **旧配置布局**：Service Worker 不再回退读取 OPFS 根目录 `nos-config/system.json`，只读 `nos/nos-config/system.json`。
- **依赖/脚本**：移除 `selenium-webdriver`、`@rollup/plugin-commonjs`、`@rollup/plugin-node-resolve` 与 `scripts/generate-test-html.js`。
- **归档**：移除 `others/` 下的 Rust 学习工程。
- **`locale-text.json`**：清理已删除页面遗留的 55 条孤儿词条（96 → 41）。

### Changed

- **Peer 互联**：新增 `PeerSession`/`Link`（FakeLink、WS Relay、RTC）、SharedWorker 多标签 Hub、ECDSA P-256 身份与挑战应答、E2EE、公钥查询、appId 服务发现。
- **中继服务**：新增 `server/relay/`（Rust）：WS 多路复用、认证、离线信箱（内存/`--mailbox` 文件）。
- **`nos/locale-text`、`nos/n-icon`**：迁移到 `nos-lib/`，路径分别为 `/nos-lib/locale-text/`、`/nos-lib/n-icon/`。
- **`nos-lib` 签名机制**：新增 `nos-lib/nos-lib.json`（逐文件 SHA-256 + 根密钥签名 + 单调版本）；Service Worker 在写入 OPFS 缓存前执行 pin 校验、验签、hash 比对，并防清单回滚；开发环境（localhost / 127.0.0.1 / [::1]）跳过校验。
- **构建**：`build:hashes` 同时签发 `nos.json` 与 `nos-lib/nos-lib.json`；打包与清单排除 `*.md`、`*.sb.html`（`nos.tgz` 由 48 个文件降至 40 个）。
- **构建产物**：版本号升级到 **5.0.0**。

### Fixed

- README 目录树 `server/rust/` → `server/handshake/`，版本徽章同步。
- AGENTS.md 中机器专属绝对路径改为「仓库根目录」。
- `test-index.html` 补入 `tests/sw/noslib-manifest.sb.html`。

### Breaking Changes

- 旧前缀 `/ncomp/`、`/nos-tool/_install/`、`/nos-tool/comps/`、`/nos/locale-text/`、`/nos/n-icon/` 不再可用，请统一使用 `/nos-lib/`。
- 旧版安装在 OPFS 根目录的 `nos-config/system.json` 不再被读取。
