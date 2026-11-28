# 交互式案例

面向使用者的递进式演示，每个案例一个独立目录与页面，所有步骤都可以在浏览器里点击运行。

| 案例 | 演示内容 |
|---|---|
| `fs-browser-open/` | 写入 OPFS 文件，再通过 `/$cases-demo/hello.html` GET 打开、更新 |
| `user-profile/` | 用 `PeerIdentity` 创建/加载用户，查看 `userId`；应用层 `UserProfileStore` 写入并更新资料 |
| `peer-chat/` | 两个 `PeerNode`、ECDSA 认证、服务发现、PeerSession + E2EE 聊天 |

## 本地运行

```bash
npm run static
```

打开：

```text
http://localhost:3002/cases/fs-browser-open/index.html
http://localhost:3002/cases/user-profile/index.html
http://localhost:3002/cases/peer-chat/index.html
```

案例 03 默认使用本地 Relay，不需要额外配置。

## 说明

- 案例 01 依赖 Service Worker 的 `/$` 路由；首次打开时 `nos-version` 会自动安装。
- 案例 02 的身份由 `PeerIdentity.loadOrCreate()` 管理，资料属于应用数据，由 `nos/storage` 保存。
- 案例 03 使用 `PeerNode` + 模块化 SharedWorker，建议 Chrome / Edge；用户 A 使用默认账号，用户 B 使用命名账号 `demo-b`，两个用户各自使用不同的 SharedWorker 名称。
