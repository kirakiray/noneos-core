# nlib 官方在线库上下文

> 本文档供 AI 阅读，用于快速理解 `nlib` 目录的用途、内容规范、路由与缓存策略。

## 一、目录定位

`nlib` 是 NoneOS Core 的**官方在线库**：由官方 CDN（`core.noneos.com`）分发、**不进入 `nos.tgz` 签名包**的公共资源目录。每个顶层子目录是一个独立包，包内自带签名清单 `nos-pkg.json`。与 `nos/` 的边界：必须随系统安装、参与哈希签名校验的核心能力放 `nos/`；官方在线分发的可复用资源放 `nlib/`。

包含三类内容：

1. **安装/版本设施**：`_install/` 引导与 `<nos-version>` 组件；
2. **通用 UI 基础设施**：`<locale-text>` 组件与 `getLocaleText()` 运行时、`<n-icon>` 图标组件。
3. **试验性领域模块**：`sns1/`，建立在 Peer / Store 之上的 SNS 资料、博客、关注、点赞、个人页与广场 API。**它明确处于试验阶段，接口可能变更或移除。**

基于 `nos` 的上层项目可通过 `/nlib/{path}` 路径直接引用。

## 二、目录结构

```
nlib/
├── CONTEXT.md                  # 本文档
├── README.md                   # 面向人类的说明文档
├── locale-text/
│   ├── locale-text.html        # <locale-text> 组件
│   ├── get-locale-text.js      # getLocaleText / getLang / setLang 运行时
│   ├── nos-pkg.json            # 本包签名文件清单（构建产物，SW 校验用）
│   └── README.md               # 使用说明
├── n-icon/
│   ├── n-icon.html             # <n-icon> 图标组件
│   └── nos-pkg.json            # 本包签名文件清单（构建产物，SW 校验用）
├── sns1/
│   ├── index.js                # Sns 门面与公开导出
│   ├── constants.js            # SNS_APP_ID / SCHEMA_VERSION / COLLECTIONS / 长度限制
│   ├── normalize.js            # 输入校验、记录 id、分页与错误聚合辅助
│   ├── context.js              # 共享上下文（owner/appId/service/store）与本地分页
│   ├── records.js              # profile/post/follow/like 记录解码与验签
│   ├── profile.js              # 资料发布与读取
│   ├── posts.js                # 博客发布、编辑、删除与分页
│   ├── follows.js              # 关注、取关、关注列表与关注数统计
│   ├── likes.js                # 点赞、取消点赞、是否点赞与点赞列表
│   ├── feeds.js                # 个人页、广场与关注动态聚合
│   ├── nos-pkg.json            # 本包签名文件清单（构建产物，SW 校验用）
│   └── README.md               # 试验性声明、API 与数据约定
├── nos-version/
│   ├── nos-version.html        # 安装/版本入口组件
│   └── nos-pkg.json            # 本包签名文件清单（构建产物，SW 校验用）
└── _install/
    ├── main.js                 # 安装/升级主流程（install/check/installServiceWorker/updateSystemConfig）
    ├── util.js                 # 验签与在线数据（PINNED_ROOT_KEY_HASHES 信任锚、verifyRootCert/verifyRootStatus/getOnlineData/registerSw/clearSw）
    ├── register.js             # 测试环境快速注册 SW
    ├── _install-nos.html       # nos-version 手动测试页（未纳入 test-index 编排）
    └── nos-pkg.json            # 本包签名文件清单（构建产物，SW 校验用）
```

## 三、内容说明

### `locale-text/`（`<locale-text>` + `getLocaleText`）

轻量 i18n：`<locale-text>` 组件按 `lang` 声明多语文案，`getLocaleText()` 供脚本使用；语言判定与站点根目录 `/locale-text.json` 回退逻辑都在 `get-locale-text.js`。书写规范与 API 见 [locale-text/README.md](locale-text/README.md)。

### `n-icon/`（`<n-icon>`）

图标组件：按 `icon` 属性（Iconify 名称）拉取 SVG，并基于 `nos/storage` 的 `n-icon` 空间做持久化缓存，避免重复网络请求。

### `nos-version`（`<nos-version>`）

- **路径**：`nlib/nos-version/nos-version.html`
- **依赖**：`../_install/main.js`（相对引用，与 `_install/` 同级故路径稳定）
- **功能**：安装/版本入口组件，UI 状态机为 loading → installed（含 upgradable 按钮）/ installing（进度条）/ 未安装（Install 按钮）。
- **属性**：`auto-install`（存在时检测到未安装或可升级即自动触发安装）。
- **事件**：`installed`（`{version}`）、`upgradable`（`{version, lastVersion}`）、`uninstalled`、`install-start`、`install-progress`（`{step, desc, total}`）、`install-complete`、`check-start`、`error`（`{message, phase: "check"|"install", error}`，`error` 为原始错误对象，供消费方读取 stack / cause）。

### `_install/`（安装/升级引导）

- `main.js`：导出 `install` / `check` / `installServiceWorker` / `installSystemFile` / `updateSystemConfig`。内部以 `../../` 相对引用仓库根的 `nos.tgz`、`nos/` 源码（目录处于顶层，层级恰与迁移前一致）。
  - `check()` 判定：`serviceWorkerVersion` 或 `systemConfig.version` 缺失，或 `systemConfig.mode !== "local"`（`mode:"online"` 是安装过程的过渡态，装到一半被打断会停留在此）→ 返回 `uninstalled` 触发重装自愈；否则版本与线上一致返回 `installed`、不一致返回 `upgradable`。版本比对用 `getOnlineData({ allowCache: true })`：在线配置拉取失败（网络异常/被拦截）时降级用 `nos/storage` 缓存的最近一份在线校验通过的数据（视为已安装、跳过升级判断），全新安装无缓存可降级时抛可读错误；install 流程（`installServiceWorker` / `installSystemFile`）不降级、必须实时在线。
- `util.js`：导出 `verifyRootStatus` / `verifyRootCert` / `getOnlineData` / `registerSw` / `clearSw`；内置 `PINNED_ROOT_KEY_HASHES` 信任锚（由 `scripts/rotate-root.js` 自动重写，路径硬编码于该脚本，移动目录时必须同步）。`getOnlineData({ allowCache = false } = {})`：`allowCache` 为 `true` 时 root-cert.json / nos.json 在线拉取失败降级用 `nos-root-trust` 空间的缓存（`cached-root-cert` / `cached-nos-json`，写入时机 = 每次在线拉取且校验通过后；降级数据不回写），无缓存抛带 cause 的可读错误；默认 `false` 原样抛网络错误。
- `register.js`：测试环境快速注册 SW，测试文件以 `import registration from "/nlib/_install/register.js"` 引用。
- `nos-pkg.json`：本包签名清单，由 `npm run build:hashes` 生成；`_install/` 实时回源但不缓存，生产环境仍按此清单校验。
- 信任链机制详见 [CONTEXT.md「根证书信任集」](../CONTEXT.md#根证书信任集与发布签名链) 与 skill 的 `references/root-cert.md`。

### `sns1/`（试验性 SNS 领域层）

- **入口**：`import { Sns } from "/nlib/sns1/index.js"`，使用 `Sns.open(user)` 打开默认 `noneos-sns` 命名空间。
- **模块结构**：`index.js` 仅保留 `Sns` 薄门面；内部按 `constants` / `normalize` / `context` / `records` / `profile` / `posts` / `follows` / `likes` / `feeds` 拆分，公开 API 与导出常量不变。
- **能力**：`publishProfile` / `publishPost` / `editPost` / `deletePost` / `follow` / `following` / `followingOf` / `user` / `square` / `likedBy` / `like` / `isLiked` / `unlike`。
- **资料**：资料是账号级 `PeerUser.card`；先 `user.updateCard(patch)`，再用 `sns.publishProfile()` 发布到 SNS `profiles`。`profiles` 记录的 `stats.followingCount` 是关注数量缓存，`follow()` / `unfollow()` 后全量重算并重新发布，`sns.user()` 返回 `followingCount`。
- **规则**：`like(post)` 是用户主动点赞，不依赖关注关系；把原始签名帖子作为快照存进自己的 `likes`，供其他人通过 `likedBy`、个人页或 `square` 读取。
- **数据**：`profiles`、`posts`、`follows`、`likes` 四个普通 Store 集合，默认 `appId = noneos-sns`，当前 schema `v = 1`。
- **边界**：无全局索引，广场只聚合当前 `services.find()` 可发现的在线用户及本地内容；公开 Store 数据没有私密性；快照不能撤回；接口和 schema 均可能调整或移除。
- 完整 API 与注意事项见 [sns1/README.md](sns1/README.md)。

## 四、使用方式

```html
<l-m src="/nlib/n-icon/n-icon.html"></l-m>
<n-icon icon="mdi:home"></n-icon>
```

跨域页面加载安装组件使用完整官方地址：

```html
<l-m src="https://core.noneos.com/nlib/nos-version/nos-version.html"></l-m>
<nos-version auto-install></nos-version>
```

## 五、路由与缓存

路由注册在 `sw/src/main.js`（根 CONTEXT.md 第二节有汇总表）：

- **`/nlib/{path}`** → `handleNlibRequest`（`sw/src/modules/cache-handlers.js`，SWR 工厂）：
  - **`localhost:*`（dev）**：网络优先，候选源依次为 `localhost:3002` → 官方源 → 同域兜底；成功后同步写 OPFS 缓存。
  - **非本地**：SWR 策略，单一候选源 `https://core.noneos.com/nlib/{path}`；5 分钟内存 TTL（SW 进程内 `lastRefreshAt: Map`），过期后重新拉取、校验通过才覆盖；OPFS 存文件本体，已验签清单按包存于 `nlib/.manifests/{pkg}.json`。
  - OPFS 缓存键即 path，落在 `nlib/` 目录。
  - **签名校验**（`sw/src/modules/nlib-verify.js`）：由请求路径解析出所属顶层包，只拉取该包的 `nlib/{pkg}/nos-pkg.json`（`no-store`）→ pin 校验签名者 → 验签 → 文件 hash 比对，通过后才写 OPFS；缓存命中直接返回。清单 `version` 按包防回滚，版本升高时只清空该包的 OPFS 缓存目录 `nlib/{pkg}/`；localhost / 127.0.0.1 / [::1] 跳过校验。清单不收录 `*.md` 与 `*.sb.html`，清单内路径相对包目录。
- **`/nlib/_install/{path}`** → `handleOfficialSourceRequest`（`sw/src/modules/official-handle.js`）：安装引导必须实时回源，**不读写任何缓存**；`localhost:3002` 直接 fetch，其他 localhost 代理到 3002，生产回源官方。生产环境同样按 `_install/nos-pkg.json` 验签，失败返回 502。

## 六、开发规范

1. 每个组件独占一个子目录，目录名与组件标签名保持一致（`n-` 前缀组件去掉 `n-`）。
2. 组件入口文件命名为 `{tag-name}.html`，建议配套同名 `{tag-name}.sb.html` 测试。
3. 组件内部引用 `nos` 能力时：需要在 SW 接管前也能通过完整 CDN URL 直接加载的组件，使用相对路径 `../../nos/...`；只在 SW 宿主内运行的组件可用绝对路径 `/nos/...`，保持在不同项目中路径一致。
4. 新增资源前，先确认它应该放 `nos/`（进签名包随系统安装）还是 `nlib/`（在线分发），不要把应随包安装的内容放进 `nlib/`。
5. 移动/重命名本目录内容时，必须同步：`sw/src/main.js` 路由、`scripts/rotate-root.js` 的 `clientUtilPath`、各文档与 skill 引用。
6. 修改本目录任何文件后必须重跑 `npm run build:hashes`（重新签发对应包的 `nos-pkg.json`），否则 SW 校验会失败；只跑 `build:sw` 不会更新清单。签发是增量的：文件清单（hash/size）未变且现有签名仍由当前 active 密钥有效签发的包沿用原清单，不改 `version`/`signTime`；只有变化或签名者不匹配的包才重签。新增顶层包时构建脚本会自动发现并签发清单，同时需在测试与文档中同步登记。
