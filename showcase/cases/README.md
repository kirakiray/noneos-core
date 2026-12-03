# 交互式案例

面向使用者的递进式演示，每个案例一个独立目录与页面，所有步骤都可以在浏览器里点击运行。

| 案例 | 演示内容 |
|---|---|
| `fs-browser-open/` | 写入 OPFS 文件，再通过 `/$cases-demo/hello.html` GET 打开、更新 |
| `user-profile/` | 用 `PeerUser` 创建/加载用户，查看 `userId`；更新并读取 `user.card` |
| `peer-store/` | 作者写入本地 Store，读者用 `find()` 拿到作者 userId，再按 userId 拉取博客记录 |
| `peer-store-page/` | `queryPage` 分页：稳定排序、`nextCursor`、多页读取 |
| `peer-store-delete/` | `delete` tombstone 与 `includeDeleted` 对比 |
| `peer-store-cache/` | 读者先 `cache.sync`，再按需 `cache.queryPage`，作者离线仍可读取 |
| `peer-user/` | 一个 `PeerUser` 连接多条 Relay，服务跨连接声明、发现和读取 |
| `peer-store-share/` | B 缓存并分享 A 的签名记录；A 离线后 C 通过 B 拉取 |
| `signature/` | ECDSA 签名、原内容验证、篡改内容验证失败 |
| `credential/` | PeerCredential 可验证凭证、自定义 data、自验证与篡改检测 |
| `nos-version/` | `<nos-version>` 安装/升级入口的用法 |
| `locale-text/` | `<locale-text>` 与 `getLocaleText()` 多语言示例 |
| `n-icon/` | `<n-icon>` 图标加载示例 |

## 本地运行

```bash
npm run static
```

打开：

```text
http://localhost:3002/showcase/cases/fs-browser-open/index.html
http://localhost:3002/showcase/cases/user-profile/index.html
http://localhost:3002/showcase/cases/peer-store/index.html
http://localhost:3002/showcase/cases/peer-store-page/index.html
http://localhost:3002/showcase/cases/peer-store-delete/index.html
http://localhost:3002/showcase/cases/peer-store-cache/index.html
http://localhost:3002/showcase/cases/peer-user/index.html
http://localhost:3002/showcase/cases/peer-store-share/index.html
http://localhost:3002/showcase/cases/nos-version/index.html
http://localhost:3002/showcase/cases/locale-text/index.html
http://localhost:3002/showcase/cases/n-icon/index.html
```

Store 案例默认使用本地 Relay，不需要额外配置。

API 结构图与各 API 文档：[`/showcase/api/index.html`](/showcase/api/index.html)。

## 说明

- 案例 01 依赖 Service Worker 的 `/$` 路由；首次打开时 `nos-version` 会自动安装。
- 案例 02 的用户由 `PeerUser.ensure()` 管理，卡片直接挂在 `user.card` 上。
- 案例 03 演示 Store MVP：作者 B 发布到本地 Store，读者 A 用 `find()` 拿到作者 userId，再用该 userId 拉取并验证博客记录。
- 案例 03.1 演示 `queryPage()` 的 cursor 分页和稳定排序。
- 案例 03.2 演示 `delete()` 生成的 tombstone，以及 `includeDeleted` 同步语义。
- 案例 03.3 演示 `cache.sync()`、`cache.queryPage()` 和清理缓存。
- 案例 04 演示 identity 级 `PeerUser` 和双 Relay、手动断开/重连与意外断线自动重连；需要同时启动 8081 / 8082。
- 案例 05 演示 `cache.share()` 转发：A 离线后 C 通过 B 读取 A 的签名记录。
- 案例 06 演示 `identity.sign()` 与 `verifySignature()`，包括篡改失败。
- 案例 07 演示 `PeerCredential.issue()` / `verify()`：对象自带公钥，可授予 subject 权限或勋章。
- 案例 03 使用模块化 SharedWorker，建议 Chrome / Edge。
