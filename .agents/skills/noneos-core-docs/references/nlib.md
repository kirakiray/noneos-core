# nlib（官方在线库）

`nlib` 由官方 CDN `core.noneos.com` 分发，不进入 `nos.tgz` 签名包；通过 `/nlib/{path}` 引用。

## 当前组件

| 组件 | 路径 | 说明 |
|---|---|---|
| `<nos-version>` | `/nlib/nos-version/nos-version.html` | 安装/版本入口；`auto-install` 自动安装 |
| `<locale-text>` | `/nlib/locale-text/locale-text.html` | 多语言文本 |
| `<n-icon>` | `/nlib/n-icon/n-icon.html` | 图标 |
| 安装引导 | `/nlib/_install/` | Service Worker 注册与安装流程 |

旧 4.x 的 `<n-user-name>`、`<n-user-status>` 已随用户系统重写移除；5.0 的 peer 身份只提供 `userId`，应用需要用户名/资料时自行基于应用数据实现。

```html
<l-m src="/nlib/n-icon/n-icon.html"></l-m>
<n-icon name="home"></n-icon>
```

命名规范：nos 能力相关组件用 `n-` 前缀；`nos-version` 为历史例外。

## 分包签名校验

`nlib/` 下每个顶层目录是一个独立包，包内自带构建产物 `nos-pkg.json`：

- 清单内容 `{ version, publicKey, signTime, hashes, signature }`，`hashes` 为该包文件的整文件 SHA-256（路径相对包目录，不收录 `*.md`、`*.sb.html` 与清单自身），由根证书 active 密钥签发。
- SW 加载 `/nlib/<pkg>/<relPath>` 时只拉取该包的清单（`no-store`），先用构建期注入的根证书未退役公钥 pin 校验签名者、再验签，最后比对文件 size/hash，通过后才写 OPFS 缓存。
- 每个包的清单版本独立单调递增，防回滚；版本升高时只清空该包的缓存目录。清单缓存在 `nlib/.manifests/<pkg>.json`。
- `/nlib/_install/` 始终实时回源、不缓存，但生产环境同样按 `_install/nos-pkg.json` 校验；开发环境（localhost / 127.0.0.1 / [::1]）跳过校验。
- 改动 `nlib/` 任何文件后必须重跑 `npm run build:hashes` 重新签发对应包的 `nos-pkg.json`。签发是增量的：文件清单未变且现有签名仍由当前 active 密钥有效签发的包会沿用原清单（不改 `version`/`signTime`），只有变化或签名者不匹配的包才重签。
