# SNS 多窗口测试台

一个用于测试 SNS 多用户交互的工具页面：在同一屏里放 4 个 iframe，每个 iframe 使用
一个独立的 `http://localhost:3011`–`http://localhost:3014` origin，打开
`/nos-tool/sns/`。不同端口对应不同的浏览器存储分区，因此每个窗口都有独立的
Service Worker、IndexedDB、OPFS 和本地账号，可以安全地模拟 4 个用户互相交互。

## 使用

先启动静态服务器和 Relay：

```bash
npm run static   # 3002 + 3011–3014
npm run relay
```

然后用浏览器打开：

```text
http://localhost:3002/nos-tool/sns-multi/
```

> 如果修改前已经在运行 `npm run static`，需要先结束旧进程再重启，才会开始监听
> 3011–3014 这几个 SNS 测试端口。

## 页面操作

- 每个窗口默认账号为 `sns-a` 到 `sns-d`，会自动连接 `ws://localhost:8081`
- 修改窗口顶部账号后按 Enter，会重新加载该窗口并使用新账号连接同一个 Relay
- `刷新` 重新加载单个窗口，`刷新全部` 重新启动 4 个窗口
- `放大 / 还原` 将单个窗口铺满测试区
- `↗` 在新标签页打开当前窗口的 SNS origin
- `默认账号` 恢复为 `sns-a`…`sns-d`

也可以用 URL 参数自定义初始账号与 Relay：

```text
/nos-tool/sns-multi/?accounts=sns-a,sns-b,sns-c,sns-d&relay=ws%3A%2F%2Flocalhost%3A8081
```

页面加载 iframe 前会先经过 [bootstrap.html](./bootstrap.html)：它在该 origin 注册
`/sw.js` 并等待 Service Worker ready，然后跳转到该 origin 的 `/nos-tool/sns/`，
这样新端口第一次打开也能加载 `/gh/...` 资源。因为通过 Service Worker 代理的
SharedWorker 在这些开发端口上无法稳定加载，窗口的 SNS URL 会附带 `peerLocal=1`，
让 SNS 使用页面内 PeerCore 降级模式；四个窗口仍各自拥有独立的存储和连接。
端口配置来自 [config.js](./config.js)，`scripts/static.js` 使用同一份
`SNS_TEST_PORTS` 列表。
