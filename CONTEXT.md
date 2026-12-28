# noneos-core 项目上下文

> 本文档供 AI 阅读，描述项目的客观情况（技术栈、目录结构、运行时路径映射、开发命令、模块清单）。**规则与约束请见 [AGENTS.md](AGENTS.md)**。

## 一、核心技术架构

- **底层架构 (Base Layer)**：基于 `noneos-core` 开发。
  - 涉及文件系统、用户管理及服务通信时，请参考 `noneos-core-docs` 知识库，它的地址在 .agents/skills/noneos-core-docs/SKILL.md。
- **应用框架 (Application Layer)**：基于 `ofa.js` 开发。
  - 进行组件开发、路由配置或状态管理时，请参考 `ofajs-docs` 知识库。

## 二、项目结构与运行时路径映射

> ⚠️ **关键概念**：仓库源码路径 ≠ 浏览器运行时 URL。本项目的 Service Worker 会将一组"虚拟 URL 前缀"映射到不同的后端（本地 OPFS / CDN / 官方源 / 远端用户）。**在仓库中查找文件时，永远以仓库目录结构为准，不要把运行时 URL 当作源码路径去搜索。**

### 源码目录（仓库内真实存在的文件）

| 目录 | 角色 |
|------|------|
| `nos/` | 核心能力层（fs/storage/crypto/util/peer，根证书 `root-cert.json`；`peer` 为 5.1 PeerCore 架构：`PeerUser + PeerClient + PeerCore`（账号级 Worker）+ 每 peer 一个 `PeerSession`（SecureLink 整帧加密、多 Relay 候选链路、密钥轮换 resync）） |
| `nlib/` | nos 官方在线库（CDN 分发，不进 `nos.tgz` 签名包）：`<nos-version>`、`<n-icon>`、`<locale-text>`、i18n 运行时 `getLocaleText`、安装/升级引导 `_install/` 与试验性 `sns1/`；任何基于 noneos-core 的系统都可通过 `/nlib/` 直接使用 |
| `sw/` | Service Worker 源码（`sw/src/`，构建产物 `sw/dist.js`、`sw/dist.min.js`） |
| `server/relay/` | 5.0 Rust 中继服务（WS 多路复用、认证、公钥/服务查询、可选持久化信箱；详见 `server/relay/CONTEXT.md`） |
| `nos-tool/` | 内置工具集（file-explore、system-info、locale-text-tool、rtc-tool、peer-sandbox、peer-store-sandbox、peer-game、peer-large、sns、sns-multi）；任何基于 noneos-core 的系统都可通过 `/nos-tool/` 直接使用 |
| `.agents/skills/` | Skill 知识库（`noneos-core-docs` 等） |
| `tests/` | sibyl-test 测试用例（peer / fs / storage / crypto / sw / 安装信任） |
| `showcase/` | 官网展示：`cn/`、`en/` 双语页面（`cases/` 交互式案例、`api/` API 文档与结构图、`articles/` 架构文章），`shared/` 存放跨语言 CSS 与辅助脚本；根 `index.html` 只做语言入口，按 `localStorage.lang` 或浏览器语言跳转到 `/cn/` 或 `/en/` |
| `scripts/` | 构建/打包/测试脚本 |

### 运行时虚拟路径（由 Service Worker 在运行时映射，**仓库内不存在**）

| URL 前缀 | 实际映射目标 | 处理器（sw/src/modules/） |
|----------|------------|---------------------------|
| `/nos/...` | online 模式（默认）直接同域 fetch；local 模式映射到 OPFS `systemConfig.nosMapPath`（如 `nos/nos-{version}/`，公共系统目录 `nos/` 内）；dev 时 localhost:3002 直连、其他 localhost 端口先代理到 3002 | nos-handle.js |
| `/gh/{path}` | `https://cdn.jsdelivr.net/gh/{path}` | cache-handlers.js |
| `/npm/{path}` | `https://cdn.jsdelivr.net/npm/{path}` | cache-handlers.js |
| `/nlib/{path}` | 生产：`https://core.noneos.com/nlib/{path}`（SWR 缓存到 OPFS，写盘前按该文件所属包的 `nlib/<pkg>/nos-pkg.json` 验签 + 验 hash）；dev：localhost:3002 优先（网络优先，跳过验签）。其中 `/nlib/_install/` 为安装引导，始终实时回源、不缓存（同样验签） | cache-handlers.js / official-handle.js / nlib-verify.js |
| `/nos-tool/{path}` | 生产：`https://core.noneos.com/nos-tool/{path}`；dev：localhost:3002 优先 | official-handle.js |
| `/$mount-{id}>/{path}` | 本地挂载目录（IndexedDB 中持久化的 FileSystemHandle） | mount-handle.js |
| `/$/{path}` | 本地 OPFS 系统目录文件 | file-handler.js |
| `/__config` | 特殊路由：触发 SW 重载 `nos/nos-config/system.json` 并返回版本信息 | main.js 内联 |

### 部署/入口运行时产物（**非源码**）

| 文件 | 角色 | 是否需手动修改 |
|------|------|---------------|
| `/index.html` | 语言入口 HTML：按 `localStorage.lang` 或浏览器语言跳转到 `/cn/` 或 `/en/` | 是（语言入口逻辑） |
| `/sw.js` | SW 注册桥接文件：`importScripts("/sw/dist.js")` | 仅 import 行（不要改成 dist.min.js） |
| `/nos.json` | 在线版本与哈希清单（构建产物，由 `scripts/pack-nos.js` 生成） | 否（构建生成） |
| `nlib/<pkg>/nos-pkg.json` | 每个 nlib 包的独立文件哈希清单与签名（构建产物，由 `scripts/sign-nlib-hashes.js` 生成，SW 只加载当前使用包的清单） | 否（构建生成） |
| `/root-status.json` | 根密钥吊销状态（泄漏保底机制，见 `scripts/rotate-root.js revoke`；效力来自域名信任根，不签名，永不入 OPFS） | 是（泄漏应急时手动/脚本更新） |
| `/nos.tgz` | 系统发布包（USTAR tar + gzip，无时间戳、可复现构建；构建产物） | 否（构建生成） |
| `/404.html` | Cloud Pages 404 页面 | 视部署需求 |

## 三、开发与构建命令

### 开发环境（dev）

启动完整 dev 联调环境（需 3 个终端并行）：

| 命令 | 作用 | 监听地址 |
|------|------|---------|
| `npm run static` | 启动静态文件服务器（`scripts/static.js`，监听 3002 常规开发端口，以及 3011–3014 的 SNS 多窗口测试 origin） | `http://localhost:3002` |
| `npm run watch:sw` | 监听 `sw/src/**` 自动重建 SW（可与 static 合并成 `npm run dev`） | — |

便捷组合：
- `npm run dev` = `npm run static` + `npm run watch:sw`（不含 ws，需另起）
- `npm start` = 本地正式部署用的静态服务器（`localhost:30028`，默认握手服务器会包含线上节点；同时也是自动化测试使用的端口）


> Rust 服务端已归档，新的 relay/signaling 服务将在重写阶段加入并补充启动命令。

### 构建

| 命令 | 作用 |
|------|------|
| `npm run relay` | 启动新 Rust 中继服务（默认 8081） |
| `npm run test:relay` | 运行 Rust 服务端测试 |
| `npm run test:sns` | 运行 SNS API 与多 origin 浏览器集成测试（需先启动 `npm run static` 与 `npm run relay`） |
| `npm run build` | 完整构建 = `build:hashes`（hash 计算 + 签名 + 重打包 + 一致性校验）+ `build:sw` + `build:skill` |
| `npm run build:sw` | 通过 Rollup 构建 SW（产出 `sw/dist.js` + `sw/dist.min.js`） |
| `npm run build:hashes` | 计算并签名 `nos/` 源码哈希（产出 `nos.json`）→ 重打 `nos.tgz`（`scripts/pack-nos.js`，USTAR tar + gzip，无时间戳）→ `scripts/verify-pack.js` 校验包与清单逐文件一致（hash/size 与安装器同算法）；同时按顶层包逐个计算并**增量签发** `nlib/<pkg>/nos-pkg.json`（`scripts/calculate-nlib-hashes.js` + `scripts/sign-nlib-hashes.js` + `scripts/verify-nlib-manifest.js`）：文件清单未变且现有签名仍由当前 active 密钥有效签发的包直接沿用原清单（不改 `version`/`signTime`），只重签变化或签名者不匹配的包。打包与清单会跳过 `*.md` 与 `*.sb.html`（纯文档/测试，不参与运行时）。**hash 清单与系统包必须同源：改了 `nos/` 后必须重跑本命令**，只刷 hash 不重打包会让客户端安装校验失败；**改了 `nlib/` 后也必须重跑**，否则 SW 校验不过 |
| `npm run build:skill` | 构建 `.agents/skills/noneos-core-docs` 知识库（生成 `noneos-core-docs.zip`）；打包前会把仓库 `package.json` 的版本号幂等写入 SKILL.md frontmatter 的 `version` 字段 |
| `npm test` | 运行 sibyl-test 测试套件（`sb-test -p 3002`）。CLI 会先同步根目录测试清单 `test-index.html` 再执行。5.0 重写期间清单纯计算/fs/storage/sw/安装信任用例；新分层测试会随阶段加入 |
| `npm run bump` | 升级版本号 = `bump.js` + `npm i` + `npm run build` |

> **重要**：修改 `sw/src/` 下任何文件后必须重新运行 `npm run build:sw`（或开发期使用 `npm run watch:sw`），否则线上 SW 不会生效。

### 根证书信任集与发布签名链

发布完整性依赖两级签名：根证书信任集 `nos/root-cert.json` 是信任锚，`nos.json`（版本 + `hashes.json` 文件哈希清单）必须由信任集中 **active** 状态的密钥签发。客户端安装/更新时（`nlib/_install/util.js`）执行校验：

1. `root-cert.json` 为信任集格式：`{ type, name, generation, signTime, publicKey, keys: [{ id, publicKey, status: active|grace|retired }], signature }`，`generation` 单调递增；
2. 整体签名必须来自信任集中 active/grace 的密钥（`verifyData`）；
3. 信任链二选一：全新安装（无本地缓存）时签名者公钥指纹必须命中代码内置的 `PINNED_ROOT_KEY_HASHES`；已有缓存时签名者必须属于上一份受信信任集的有效密钥，且 `generation` 不回滚（缓存放 `nos/storage` 的 `nos-root-trust` 空间）；
4. `nos.json` 验签通过，且其 `publicKey` 属于信任集 active 密钥。

> **nlib 签名（SW 侧）**：每个顶层包目录有自己的 `nlib/<pkg>/nos-pkg.json`，由同一根证书 active 密钥签发，内容是 `{ version, publicKey, signTime, hashes, signature }`（`hashes` 为该包文件的整文件 SHA-256，路径相对包目录）。SW 在构建期把根证书中未退役公钥通过 Rollup 注入 `nlib-verify.js` 作为 pin；首次需要某包文件时只拉取该包的清单（`no-store`）→ pin 校验签名者 → `verifyData` 验签 → 文件 hash 比对通过后才写 OPFS。每个包的 `version` 独立单调递增，发现低于缓存版本时拒绝回滚；版本升高时只清空该包的 OPFS 缓存目录。开发环境（localhost / 127.0.0.1 / [::1]）跳过整套校验。**边界**：SW 激活前的 `nos-version` / `_install` / 入口页 `locale-text` 仍只依赖 HTTPS 与域名信任。

密钥文件：根密钥 `rootkeys/root.json`（id 为 `root`，被 gitignore，**不入库**）；轮换新增密钥存 `rootkeys/keys/<id>.json`。轮换用 `scripts/rotate-root.js`（`check`：校验根密钥配对；`init` / `add <id>`：新钥以 grace 加入、旧钥签名；`promote <id>`：新钥转 active、旧钥 retired、改由新钥签名；`swap-root`：手动换根——新钥放 `rootkeys/root.json`、旧钥保留为 `rootkeys/root-legacy.json` 后执行，自动重签证书并把客户端 `PINNED_ROOT_KEY_HASHES` 重写为所有未退役密钥的指纹，随后过渡期满用 `retire root-legacy` 彻底退役；`revoke <id|指纹>`：吊销密钥；`pin-hash [id]`：输出指纹）。所有变更命令都会自动重写 pin 并重算 hashes、重签 `nos.json`、重打 `nos.tgz`、增量重签 `nos-pkg.json`（经 `build:hashes` 全链；密钥切换后因签名者不匹配会全量重签）。发布流程：`npm run build:hashes`（计算 hashes → `sign-hashes.js` 按 active 密钥签发 `nos.json` → `pack-nos.js` 重打 `nos.tgz` → `verify-pack.js` 校验包与清单一致 → 按包计算 nlib hashes → 逐包签发或沿用 `nlib/<pkg>/nos-pkg.json` → 校验各包清单）。

**泄漏保底机制（吊销）**：根目录 `root-status.json`（`{ type, signTime, minGeneration, revokedKeyHashes }`）是独立于签名体系的域名信任根——其真实性由部署渠道（HTTPS + 域名控制权）保证，因此**不签名**（用根私钥签会被泄漏钥一并伪造，毫无意义）。放在仓库根目录（`nos/` 之外），与 `nos.json` 一样不经过 SW 的 `/nos/` OPFS 代理，保证客户端永远读到线上版本。客户端更新时一并拉取（`no-store`，失败则降级用 `nos/storage` 缓存的最后一份；从未获取到则跳过）：证书 generation 低于 `minGeneration`，或信任集中任一密钥指纹命中 `revokedKeyHashes`，直接拒绝。主私钥泄漏后执行 `node scripts/rotate-root.js revoke root` 并部署，攻击者用泄漏钥签发的一切信任集立即失效，随后换钥重签恢复服务。该机制的前提是渠道未被攻破。

> 根证书信任集 `nos/root-cert.json` 的 OPFS 副本可供业务离线读取（完整性由安装时对 `nos.json` 的哈希校验保证）；但安装（install）校验链不信任任何本地副本——pin、链式信任、generation 与 `root-status.json` 吊销检查共同保证只认线上新签的信任集。**唯一例外**：`check()` 的版本检测（`getOnlineData({ allowCache: true })`）在在线配置拉取失败（网络异常/被拦截）时，允许降级用 `nos/storage` 缓存的最近一份在线校验通过的数据（信任集 `cached-root-cert` 与 `nos.json` `cached-nos-json`，使用前仍完整走验签 + active key 校验），把版本比对视为已安装、跳过升级判断；全新安装无缓存可降级时抛可读错误。install 流程始终实时在线、不降级。

## 四、CONTEXT.md 模块清单

各核心模块均提供 `CONTEXT.md` 供 AI 快速理解架构与实现，无需逐文件阅读源码。

### 已有 CONTEXT.md 的模块

- [nos/fs/CONTEXT.md](nos/fs/CONTEXT.md) - 文件系统（OPFS 虚拟 FS、挂载、跨标签页同步）
- [nos/storage/CONTEXT.md](nos/storage/CONTEXT.md) - 官方键值存储（IndexedDB、类 localStorage、跨标签页同步、句柄序列化）
- [sw/CONTEXT.md](sw/CONTEXT.md) - Service Worker（请求拦截、资源代理、缓存策略）
- [nlib/CONTEXT.md](nlib/CONTEXT.md) - nos 官方在线库（公共组件、nos-version、安装引导 `_install/`）
- [server/relay/CONTEXT.md](server/relay/CONTEXT.md) - 5.0 Rust 中继服务（WS 多路复用、认证、服务发现、信箱）
- [nos/peer/CONTEXT.md](nos/peer/CONTEXT.md) - Peer 用户互联（PeerUser/PeerClient/PeerCore 三层、一 peer 一会话、RelayPool、RtcCoordinator、Store 应答唯一）

> **5.1 用户互联已重写**：5.0 的 `PeerUser + PeerRuntime + RelayNode + Peer + PeerIdentity + PeerSession + Link` 演进为 `PeerUser + PeerClient + PeerCore`（账号级 SharedWorker，无 SharedWorker 环境页面内降级）：SecureLink（握手 + 整帧加密 + 密钥轮换）→ 每 peer 一个会话（多 Relay 只是候选链路，failover 无重复投递）→ WS Relay → RTC（leader 标签页托管 PC）→ Store 应答唯一（Worker 内 Responder）。

- **职责边界**：数据帧由 Core 自动选路（按 Relay RTT/可用性，RTC 升级后仍可 `via: "relay"` 强制走中继）；业务消息带 `via: "relay" | "rtc"`；一个账号一个 SharedWorker（名字恒为 `noneos-peer-${account}`，重连不换名），页面通过 `PeerClient` RPC/事件访问 Core。
- `nos/peer/`（见 [nos/peer/README.md](nos/peer/README.md)）：
  - `core.js` `PeerCore`：会话编排（每 peer 一个 `PeerSession`、候选链路切换、TOFU pin、`StoreResponder` 唯一应答）+ 端口协议
  - `relay-pool.js` `RelayPool`：连接生命周期（认证/mux/指数退避重连/探测评分；意外断开经 "closed" 事件交回 Core 决定会话去留）
  - `rtc-coordinator.js` + `rtc-proxy-link.js`：RTC 升级状态机（申请/挂载/撤离；leader 切换时 Core 主动 detachAll 再重建）
  - `client.js` `PeerClient`：端口 RPC（全请求带超时）、事件分发、leader 标签页托管 `RtcLeader`、pagehide/pageshow 自愈、无 SharedWorker 降级
  - `secure-link.js`：多链路挂载、收到对端新 hello 时就地密钥轮换（`onHandshake({ rotated })` → `session.resync()`）、hello 重放缓存防重放
  - `auth.js`：签名带 `noneos-peer-auth-v1|` 域前缀（服务端 `server/relay/src/auth.rs` 同步验签，防签名 oracle）
  - `store-local.js` + `store-wire.js`：签名记录、全序 `updatedAt DESC → id DESC → authorId ASC`（游标含 authorId，跨作者同毫秒同 id 不丢记录）、tombstone、`response-too-large` 降 limit 重试
  - `user.js`：`PeerUser` 门面——`connect`/`peer`/`send`/`store.open`/`services`/`updateCard`/`relayStats()`（异步方法）/`disconnect`/`reconnect`/`close`

### 暂无 CONTEXT.md 的模块

修改这些模块时需逐文件阅读源码，建议在重大改动后补充 CONTEXT.md：

- `nos/crypto/`（5 个加密模块：AES/ECDH/ECDSA/RSA/verify）
- `nos/util/`（hash/zip/async-pool 等工具）
- `nos-tool/`（内置工具集：file-explore、system-info、locale-text-tool、rtc-tool）

## 五、多语言方案（locale-text）书写规范

多语言文案**必须严格按照以下格式书写**，才能被 `nos-tool/locale-text-tool` 扫描收录，进而在根目录生成 `locale-text.json`；拿到该 JSON 后即可用任意第三方工具（机翻服务、AI 辅助翻译等）批量补充 `ja`/`ko` 等语种，方便地为整个项目添加多国语言，无需改源码。

HTML 中（文案必须包在 `<locale-text>` 内，每语种一个带 `lang` 属性的子元素）：

```html
<locale-text>
  <span lang="cn">开始</span>
  <span lang="en">Get Started</span>
</locale-text>
```

脚本中（HTML 内联 `<script>` 或独立 `.js`/`.mjs` 文件均可，关键是必须通过 `getLocaleText` 函数调用；动态值用 `{key}` 占位符 + `vars`，不要用模板字符串插值）：

```javascript
import getLocaleText from "/nlib/locale-text/get-locale-text.js";

getLocaleText({ cn: "保存失败", en: "Save failed" });
getLocaleText({ cn: "网络请求失败: {msg}", en: "Network failed: {msg}" }, { msg: err.message });
```

格式不规范的条目无法被工具收录，也就无法进入中央翻译表获得扩展语种。详见 [nlib/locale-text/README.md](nlib/locale-text/README.md)。

- Peer Relay 的 `service-lookup` 支持 `limit`，默认最多返回 10 个 userId；客户端 `services.find` 仍会按 limit 做兜底截断。
