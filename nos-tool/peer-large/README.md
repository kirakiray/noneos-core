# 大消息传输实验（sendLarge）

用于体验和测试 `openApp(appId)` 上的 `sendLarge()`：

- 默认创建两个 `PeerUser`（`peer-large-a` / `peer-large-b`）并连接本机 Relay
- 两端各自 `openApp("noneos-tool-peer-large")`
- 可发送 64 KiB / 256 KiB / 1 MiB（data + meta）三档数据
- 展示 `onProgress` 进度、耗时、吞吐、分片数、端到端 ACK
- 接收端重新计算 checksum，与发送端比对，并显示 `msg.large`、`meta` 与链路（Relay / RTC）
- 支持通过 `AbortSignal` 取消进行中的传输

入口：

```text
/nos-tool/peer-large/
```

需要本地 Relay（`ws://localhost:8081`）在线。
