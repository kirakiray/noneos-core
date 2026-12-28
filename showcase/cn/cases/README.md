# 交互式案例

面向使用者的递进式演示，每个案例一个独立目录与页面，所有步骤都可以在浏览器里点击运行。

| 案例 | 演示内容 |
|---|---|
| `fs-browser-open/` | 写入 OPFS 文件，再通过 `/$cases-demo/hello.html` GET 打开、更新 |
| `user-profile/` | 创建/加载用户，更新 `user.card` 并读取验证签名 |
| `peer-connect/` | 第一层：PeerUser 连接 Relay、PeerSession 直发、查看 transport / relay |
| `peer-store-layer/` | 第二层：openApp + serve、find、queryPage |
| `peer-user/` | 一个 `PeerUser` 连接多条 Relay，RTT 评分、手动重连与意外断线自动重连 |
| `signature/` | ECDSA 签名、原内容验证、篡改内容验证失败 |
| `credential/` | PeerCredential 可验证凭证、自定义 data、自验证与篡改检测 |
| `peer-app-realtime/` | openApp 应用级实时消息：send 二进制 + meta、sendLarge 大消息分片 → 独立大消息传输实验工具见 `/nos-tool/peer-large/` |

更细的 Store 分页、删除案例保留作参考，不再在首页推荐。

## 本地运行

```bash
npm run static
```

打开：

```text
http://localhost:3002/showcase/cn/cases/fs-browser-open/index.html
http://localhost:3002/showcase/cn/cases/user-profile/index.html
http://localhost:3002/showcase/cn/cases/peer-connect/index.html
http://localhost:3002/showcase/cn/cases/peer-store-layer/index.html
http://localhost:3002/showcase/cn/cases/peer-store/index.html
http://localhost:3002/showcase/cn/cases/peer-store-page/index.html
http://localhost:3002/showcase/cn/cases/peer-store-delete/index.html
http://localhost:3002/showcase/cn/cases/peer-user/index.html
http://localhost:3002/showcase/cn/cases/nos-version/index.html
http://localhost:3002/showcase/cn/cases/locale-text/index.html
http://localhost:3002/showcase/cn/cases/n-icon/index.html
http://localhost:3002/showcase/cn/cases/peer-app-realtime/index.html
```

Store 案例默认使用本地 Relay，不需要额外配置。

API 结构图与各 API 文档：[`/showcase/cn/api/index.html`](/showcase/cn/api/index.html)。

## 说明

- 案例 01 依赖 Service Worker 的 `/$` 路由；首次打开时 `nos-version` 会自动安装。
- 案例 02 的用户由 `PeerUser.ensure("account")` 管理，卡片直接挂在 `user.card` 上。
- 案例 03 是第一层：两个 `PeerUser` 连接 Relay，查看节点并直接发送消息。
- 案例 04 是第二层：作者发布 Store 记录并 `serve()`，读者 `find()` 后 `queryPage()` 拉取并验证签名记录。
- 案例 05 演示 identity 级 `PeerUser` 和双 Relay、手动断开/重连与意外断线自动重连；需要同时启动 8081 / 8082。
- 案例 06 演示 `identity.sign()` 与 `verifySignature()`，包括篡改失败。
- 案例 07 演示 `PeerCredential.issue()` / `verify()`：对象自带公钥，可授予 subject 权限或勋章。
- 案例 08 演示 `openApp` 的应用级实时消息：`send()` 发送二进制 + `meta`、`on("message")` 按 appId 接收、`sendLarge()` 1 MiB 分片大消息与进度，以及 `claim()` / `broadcast()` 的多标签页协作。
- Store 分页、删除等更细案例保留在目录中作参考。
- 案例使用模块化 SharedWorker，建议 Chrome / Edge。
