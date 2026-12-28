# 应用实时抢点（延迟测试）

一个很小的双人反应对战，用来体验和测试 `openApp(appId)` 的应用级实时消息：

- 默认创建两个 `PeerUser`（`peer-game-a` / `peer-game-b`）并连接本机 Relay
- 两端各自 `openApp("noneos-tool-peer-game")`，通过 `game.send()` / `on("message")` 收发
- 每回合交替由一方发令：亮灯后先点击的一方得分
- 同时持续 ping / pong，显示应用通道 RTT、平均值与链路（Relay / RTC）

入口：

```text
/nos-tool/peer-game/
```

需要本地 Relay（`ws://localhost:8081`）在线。
