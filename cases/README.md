# 交互式案例

面向使用者的递进式演示，每个案例一个独立目录与页面，所有步骤都可以在浏览器里点击运行。

| 案例 | 演示内容 |
|---|---|
| `fs-browser-open/` | 写入 OPFS 文件，再通过 `/$cases-demo/hello.html` GET 打开、更新 |
| `user-profile/` | 用 `PeerIdentity` 创建/加载用户，查看 `userId`；直接更新并读取 `identity.card` |
| `peer-chat/` | 两个 `PeerNode`、ECDSA 认证、直接通过对方卡片的 userId 发消息 |
| `peer-blog/` | 作者注册博客服务，读者用 `node.services.find()` 找到作者并请求文章 |

## 本地运行

```bash
npm run static
```

打开：

```text
http://localhost:3002/cases/fs-browser-open/index.html
http://localhost:3002/cases/user-profile/index.html
http://localhost:3002/cases/peer-chat/index.html
http://localhost:3002/cases/peer-blog/index.html
```

案例 03 / 04 默认使用本地 Relay，不需要额外配置。

## 说明

- 案例 01 依赖 Service Worker 的 `/$` 路由；首次打开时 `nos-version` 会自动安装。
- 案例 02 的身份由 `PeerIdentity.ensure()` 管理，卡片直接挂在 `identity.card` 上，随身份持久化。
- 案例 03 使用对方卡片上的 `userId` 直接找到 `Peer`，不经过服务发现；用户 A 使用默认账号，用户 B 使用 `demo-b`。
- 案例 04 演示 `node.services.find()`：作者 B 注册博客服务，读者 A 找到作者并请求文章。
- 案例 03 / 04 使用模块化 SharedWorker，建议 Chrome / Edge。
