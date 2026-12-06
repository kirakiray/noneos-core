# Peer Sandbox

第一层 Peer 消息实验室。

- 默认创建两个 `PeerUser` 并连接本地 Relay
- 每个窗口底部点击「发送」即可发送随机内容
- 右侧显示接收端实际收到的内容
- 每个用户一个聊天窗口，窗口底部选择收件人并直接发送
- 自己发出的消息在右，收到的消息在左
- 新增用户后立即出现新窗口
- 显示当前链路是 `RTC 直连` 还是 `Relay 中转`

入口：

```text
/nos-tool/peer-sandbox/
```

依赖本地 Relay：

```bash
npm run relay
```
