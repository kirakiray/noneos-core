# 交互式案例

面向使用者的递进式演示，每个案例一个独立目录与页面，所有步骤都可以在浏览器里点击运行。

| 案例 | 演示内容 |
|---|---|
| `fs-browser-open/` | 写入 OPFS 文件，再通过 `/$cases-demo/hello.html` GET 打开、更新 |
| `user-profile/` | 用 `PeerIdentity` 创建/加载用户，查看 `userId`；直接更新并读取 `identity.card` |
| `peer-store/` | 作者写入本地 Store，读者用 `find()` 拿到作者 userId，再按 userId 拉取博客记录 |

## 本地运行

```bash
npm run static
```

打开：

```text
http://localhost:3002/cases/fs-browser-open/index.html
http://localhost:3002/cases/user-profile/index.html
http://localhost:3002/cases/peer-store/index.html
```

案例 03 默认使用本地 Relay，不需要额外配置。

## 说明

- 案例 01 依赖 Service Worker 的 `/$` 路由；首次打开时 `nos-version` 会自动安装。
- 案例 02 的身份由 `PeerIdentity.ensure()` 管理，卡片直接挂在 `identity.card` 上，随身份持久化。
- 案例 03 演示 Store MVP：作者 B 发布到本地 Store，读者 A 用 `find()` 拿到作者 userId，再用该 userId 拉取并验证博客记录。
- 案例 03 使用模块化 SharedWorker，建议 Chrome / Edge。
