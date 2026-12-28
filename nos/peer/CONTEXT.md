# nos/peer 模块上下文（5.1）

> 本文档供 AI 快速理解 Peer 用户互联模块的架构与实现。规则与约束见根目录
> [AGENTS.md](../../AGENTS.md)；对外 API 详见 [README.md](README.md)。

## 一、分层与运行位置

```text
页面（每个标签页）              Worker（账号级单例）                 leader 标签页
─────────────────             ─────────────────────────          ──────────────
PeerUser ─┐                    ┌──────────────────────────┐
Peer ─────┤→ PeerClient ──RPC──→ PeerCore                   │←信令/帧→ RtcLeader
          │  （RPC + 事件）      │  ├ RelayPool：N 条 Relay   │  （只管 PC/DC）
          │                    │  ├ sessions：每 peer 一个   │
          │                    │  │   PeerSession           │
          │                    │  ├ RtcCoordinator           │
          │                    │  └ StoreResponder（唯一应答）│
          └────────────────────└──────────────────────────┘
```

- **业务入口**：`PeerUser`（`user.js`）→ `PeerClient`（`client.js`，RPC + 事件）→
  `PeerCore`（`core.js`，Worker 内编排）。
- **无 SharedWorker 环境**（iOS Safari）：`PeerClient` 以 `forceLocal` 或自动
  降级为页面内 Core（`client.js` 的回环端口对）。
- **Worker 入口**：`worker.js`；Core 关闭后（最后一个标签页离开超过宽限期）
  新标签页连接会触发重建（`core.closed` 检查）。

## 二、关键不变量（改代码前必读）

1. **一 peer 一会话**：`PeerCore.#sessions` 以远端 userId 为键，每个 peer
   只有一个 `PeerSession`（一个 seq 空间）。多条 Relay 与 RTC 只是会话的
   **候选链路**（`entry.links`）；failover = `secure.setPrimary(下一条)` +
   原 seq 重发，接收端在同一会话内去重。
2. **`#createSession` 必须幂等**：`mux.link()` 会同步触发 `onMuxLink`，
   发送路径与入站路径可能重入；重入时并入既有会话。否则孤儿会话的重试
   hello 会引发密钥轮换风暴。
3. **退避链不断**：`RelayPool.ensureRelay` 复用同一 entry 对象（只重置
   字段）。`#scheduleReconnect` 用 `#relays.get(url) !== entry` 判断是否
   继续退避——换成新对象会让退避只生效一次。
4. **代际隔离**：transport 的 close 回调必须比对 `entry.transport ===
   transport`；`disconnectRelay` 先置 `state = "closed"`、清 `transport`
   再物理 close，旧事件不会误伤新连接。
5. **RTC 代理清理**：leader 切换时 `RtcCoordinator.detachAll()` 必须同时
   清 `#pending`（在途申请发给旧 leader，新 leader 永远不会回应它们），
   并通过 `reRequestAll()` 向新 leader 重新申请；会话关闭走
   `forget(peerId)` 完整清理（pending + requested + proxy）。
6. **auth 签名域分离**：客户端签名 `noneos-peer-auth-v1|{challenge}`
   （`auth.js` 的 `AUTH_DOMAIN`）；服务端 `server/relay/src/auth.rs` 的
   `verify_auth` 必须对同样拼接串验签。**改动必须两端同步。**
7. **身份与资料分离**：`PeerIdentity` 只负责密钥、userId、签名；`PeerProfile` 负责 card 的更新/签名/持久化；`PeerUser` 持有 profile，`user.card`/`user.updateCard` 是业务入口。旧版把 card 存在 identity 记录里，`PeerProfile.load` 只读迁移一次。
8. **Store 应答唯一**：查询由 Worker 内 `StoreResponder` 应答，页面侧
   `ServiceStore` 只发请求。游标全序与 tombstone 见
   `store-local.js` 头注释。
9. **RTC pending 有超时**：`rtc-open` 超过 `requestTimeout`（默认 10s）
   必须清 pending；`requested` 保留，后续 `send`/`requestRtc` 或 leader
   切换后的 `reRequestAll()` 仍可重试，不能让 pending 永久卡死。

## 三、线协议速查

| 层 | 格式 | 版本 |
|---|---|---|
| PeerSession 帧 | 16B 头（version/type/flags/seq/ack/length）+ payload | v1 |
| SecureLink | u8 kind（0=hello JSON / 1=sealed + iv12 + GCM） | hello 含临时 ECDH 公钥 + nonce + 身份签名 |
| RelayMux | version/type/fromLen/from/toLen/to + 内层帧 | v1 |
| 认证 | challenge → 签名 `AUTH_DOMAIN\|challenge` | 服务端同步验签 |
| 服务发现 | service-register / service-lookup（文本控制帧，带 limit） | limit 端到端生效 |
| Store | JSON `{ __noneosStore: 1, appId, type, requestId, ... }` | 应答方在 Worker |
| App 实时消息 | 二进制 `NAPP` 信封：version/flags/appId/channel/meta/data（data+meta ≤ 16 KiB） | Core 按 appId 订阅定向投递 |
| App 大消息 | 二进制 `NAPL` 帧：begin/chunk/ack/abort + transferId + totalBytes/chunkCount/chunkIndex（64 KiB 分片，总上限 1 MiB） | Core 每账号重组、回 ACK、再按 appId 投递；RTC 链路另有超限帧分片 |

## 四、本地存储布局

| 空间 | 内容 |
|---|---|
| `nos-peer-identity` | 身份与私钥（JWK），按账号名；不含 card |
| `nos-peer-profile` | 本机 PeerProfile 卡片（name/bio/avatar/signature），按账号名 |
| `nos-peer-pins` | 远端公钥 TOFU pin |
| `nos-peer-store` | Store 记录 / 顺序索引（`order:` `del:`）/ 索引就绪标记 |

查询应答由账号内唯一的 Worker Responder 完成。`queryPage` 的 `from` 是实际询问节点，`authors` 是接受的作者集合；某个 `from` 离线进 `errors` 且 `partial:true`。

排序与游标全序：`updatedAt DESC → id DESC → authorId ASC`（游标含
authorId）。实现细节与陷阱见 `store-local.js` 头注释与 README。

## 五、文件清单（目录分组）

```text
nos/peer/
├─ index.js / worker.js                       导出面 / SharedWorker 入口
├─ user.js / peer.js / client.js              业务门面与页面侧 RPC
├─ profile.js                                本机公开资料（PeerProfile），独立于 identity
├─ core.js / relay-pool.js                    Worker 内编排与连接生命周期
├─ identity/                                  identity（纯签名）/ card / credential
├─ protocol/                                  session / secure-link / mux /
│                                             transport / framing /
│                                             reorder-buffer / outbox / bytes
├─ rtc/                                       rtc（RtcLeader）/ rtc-coordinator /
│                                             rtc-proxy-link
├─ store/                                     store-local / store-wire
├─ app/                                       app-frame / app-realtime
└─ auth.js / public-keys.js / services.js /
   emitter.js / accounts.js                   控制帧与基础设施
```

| 文件 | 职责 |
|---|---|
| `user.js` / `peer.js` | 业务门面（PeerUser / Peer / PeerMessage / MessageReceipt） |
| `client.js` | 页面侧 RPC + 事件 + 降级 + bfcache 自愈 |
| `core.js` | Worker 内编排：会话、候选链路、端口协议、公钥 pin |
| `relay-pool.js` | Relay 连接生命周期（建连/认证/退避/探测评分） |
| `rtc-coordinator.js` / `rtc-proxy-link.js` | RTC 升级状态机与代理链路 |
| `rtc/rtc.js` | leader 标签页的 `RtcLeader`（托管真 PC） |
| `worker.js` | SharedWorker 入口（粘合层） |
| `protocol/` | 协议层：session / secure-link / mux / transport / framing / reorder-buffer / outbox / bytes |
| `identity/` | 密钥 / userId / 持久化 / 卡片对象 / 凭证；`PeerIdentity` 不持有 card |
| `profile.js` | `PeerProfile`：card 更新/签名/持久化、旧 identity 数据迁移 |
| `store/` | Store 本地数据层（store-local）与线协议（store-wire） |
| `app/` | 应用级实时消息：`app-frame.js`（NAPP 信封 + NAPL 大消息帧、16 KiB / 1 MiB 上限）、`app-realtime.js`（`PeerService` 的 send/sendLarge/message/claim/broadcast） |
| `auth.js` / `public-keys.js` / `services.js` | 认证 / 公钥 / 服务发现控制帧 |
| `emitter.js` / `accounts.js` | 基础设施 |

## 六、测试与验证

- Node：`npm run test:peer`（`tests/peer/*.node.test.mjs`；fake relay/fake
  link/memory storage 位于 `tests/peer/helpers/`，Core 通过
  `createTransport`/`storage`/`pins` 注入）。
- Rust：`npm run test:relay`（auth 域分离有专门回归测试）。
- 浏览器：showcase `cases/peer-connect`、`cases/peer-user` 等案例 +
  Playwright MCP 验收（双标签、卡片交换、Store 流程、断线重连）。
- 应用级实时消息：`tests/peer/app-frame.node.test.mjs`、
  `tests/peer/app-service.node.test.mjs`（Node 端到端 send/sendLarge/订阅隔离/上限/claim/broadcast）
  与 `tests/peer/app-service.sb.html`（浏览器 Web Locks + BroadcastChannel 多标签页）。
