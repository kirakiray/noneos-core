# nos/peer（5.1）

5.1 用户互联重写：业务入口 `PeerUser` + `Peer`（远端用户句柄）；
连接、加密、选路全部收敛进账号级 `PeerCore`（运行在 SharedWorker，
无 SharedWorker 环境自动页面内降级）。`PeerSession` / `SecureLink` /
`RelayMux` 是可复用的协议层。

## 文件

目录按内聚分组；骨架与控制帧留在顶层。

```text
nos/peer/
├─ index.js / worker.js          导出面 / SharedWorker 入口
├─ user.js / peer.js / client.js 业务门面与页面侧 RPC
├─ core.js / relay-pool.js       Worker 内编排与连接生命周期
├─ auth.js / public-keys.js / services.js   认证与控制帧
├─ emitter.js / accounts.js      基础设施
├─ identity/                     身份域：identity / card / credential
├─ protocol/                     协议层：session / secure-link / mux /
│                                transport / framing / reorder-buffer /
│                                outbox / bytes
├─ rtc/                          rtc（RtcLeader）/ rtc-coordinator / rtc-proxy-link
├─ store/                        store-local / store-wire
└─ app/                          app-frame / app-realtime
```

| 文件 | 作用 |
|---|---|
| `user.js` | `PeerUser`：本地用户聚合根（业务推荐入口） |
| `peer.js` | `Peer` / `PeerMessage` / `MessageReceipt`：远端用户句柄 |
| `client.js` | `PeerClient`：页面侧 RPC + 事件 + 降级 + bfcache 自愈 |
| `core.js` | `PeerCore`：Worker 内编排（会话 / 候选链路 / 端口协议 / pin / 应答） |
| `relay-pool.js` | `RelayPool`：连接生命周期（建连/认证/退避/探测评分） |
| `identity/identity.js` | 密钥 / userId / 签名 / 持久化 / `PeerIdentity`（不含 card） |
| `identity/card.js` | `PeerCard`：自签名公开资料卡片（依赖 identity 签名，反向不依赖） |
| `profile.js` | `PeerProfile`：本机 card 持久化、更新/签名与旧身份数据迁移 |
| `identity/credential.js` | `PeerCredential`：可独立验证的自定义凭证 |
| `protocol/session.js` | `PeerSession`：seq/ACK/重传/交付/心跳 + `resync()` |
| `protocol/secure-link.js` | `SecureLink`：握手 + 整帧 AEAD，多链路与密钥轮换 |
| `protocol/mux.js` | `RelayMux`：一条 WS 按 from/to 复用多个 peer |
| `protocol/transport.js` | `WebSocketTransport`：二进制 WS 传输（可注入实现） |
| `protocol/framing.js` / `reorder-buffer.js` / `outbox.js` / `bytes.js` | 帧编解码 / 重排 / 发送队列 / 字节工具 |
| `rtc/rtc.js` | `RtcLeader`：leader 标签页内的 RTCPeerConnection 托管；DataChannel 单条消息超限时的链路分片/重组 |
| `rtc/rtc-coordinator.js` / `rtc-proxy-link.js` | Core 内 RTC 状态机与代理链路 |
| `worker.js` | SharedWorker 入口 |
| `auth.js` / `public-keys.js` / `services.js` | 认证 / 公钥查询 / 服务发现控制帧 |
| `store/store-local.js` | 作者侧签名记录、排序/游标全序与 tombstone |
| `store/store-wire.js` | Store 线协议、页面侧 `ServiceStore`、Worker 内 `StoreResponder` |
| `app/app-frame.js` | 应用级实时消息 NAPP 二进制信封、NAPL 大消息传输帧、16 KiB / 1 MiB 上限、payload/meta 归一化 |
| `app/app-realtime.js` | `openApp` 实时 API：send / sendLarge / message / claim / broadcast / tab |
| `emitter.js` / `accounts.js` | 事件发射器 / 账号名规范 |

## 分层

```text
PeerUser（页面，业务门面）
  └ PeerClient（页面，RPC + 事件）
      └ PeerCore（账号级 Worker：多 Relay / 会话 / 选路 / RTC 协调 / Store 应答）
          ├ 每 peer 一个 PeerSession（seq 空间全局唯一）
          │    └ SecureLink（多候选链路：各 Relay 的 MuxLink / RTC 代理）
          │         ├ RelayMux → WebSocketTransport × N
          │         └ RtcProxyLink → leader 标签页的 RtcPeerConnection
          └ StoreResponder（账号内唯一的查询应答方）
```

## PeerUser（推荐入口）

```js
import { PeerUser } from "/nos/peer/index.js";

const user = await PeerUser.ensure("my-app");
await user.connect("ws://localhost:8081");
await user.connect("ws://localhost:8082"); // 多条 Relay

user.on("message", (message) => {
  console.log(message.from, message.text, message.via); // relay / rtc
});

const bob = user.peer(remoteUserId); // 同一 userId 永远同一实例
bob.on("card", (card) => console.log(card.name));
const receipt = await bob.sendText("hello"); // ACK 后 resolve
const rtt = await bob.ping();
```

- `user.identity` 是纯签名身份（密钥、userId、sign），`user.card` / `user.profile` 是本机公开资料；`user.id` 是 userId
- `user.connect()` 可以连接多条 Relay；Worker 名恒为 `noneos-peer-${account}`，
  重连只在 Core 内重建 transport，不会新建 Worker
- 同一远端只有一个会话：多条 Relay / RTC 是会话的候选链路，failover =
  切换主链路 + 原 seq 重发，接收端去重，**没有跨 Relay 重复投递**
- 会话因链路抖动关闭后，下一次 `send` 自动重建（新密钥握手，对端自动
  resync 序号）
- `user.relayStats()` / `user.probeNow()` 查看/刷新每条 Relay 的 RTT 与失败率
  （异步方法；评分是 Relay 查询 RTT 的 EWMA，不是 RTC 往返延迟）
- `user.dropRelay(relay)` 模拟意外断开（Core 自动退避重连，测试/诊断用）
- `user.disconnect(relay)` / `user.reconnect(relay)` 手动管理单条 Relay
- RTC 默认使用 Google / Cloudflare STUN；`PeerUser.ensure(account, { rtcConfig })`
  可替换或追加 TURN；`connect(relay, { rtc: false })` 关闭自动升级（账号级），
  关闭后仍可用 `user.requestRtc(peerId)` 按 peer 手动开启
- `message.via` 表示实际使用的链路（`relay` / `rtc`）
- 无 SharedWorker 环境（如 iOS Safari）自动降级为页面内 Core
- 页面隐藏（pagehide）注销端口；恢复（pageshow）时探活，端口失效自动重建
  Worker 并重连之前连接过的 Relay

### 服务与 Store

```js
const blog = await user.openApp("noneos-blog"); // 打开应用数据空间
await blog.serve();                       // 声明服务（Core 累积，重连后自动重注册）
const peers = await user.services.find("noneos-blog", { limit: 20 });

const posts = blog.store.collection("posts");
await posts.put({ title: "第一篇" }, { id: "first" });

const feed = await blog.store.queryPage({
  from: peers,                            // 向谁要
  collection: "posts",
  limit: 20,
});
```

`limit` 端到端生效：Core 向每条 Relay 按 limit 查询并合并去重后截断。

### 应用级实时消息（openApp）

`openApp(appId)` 除 `store` 外还提供应用级实时通道：帧走同一个
`PeerSession`，Core 按 `appId` 订阅定向投递，不泄漏到裸 `user.peer()` 消息。
多标签页下默认所有打开该 app 的标签页各收一份；`claim()` 后只有 owner 标签页
收远端消息，owner 可用 `broadcast()` 同步给本机其他标签页。

```js
const game = user.openApp("my-game");

game.on("message", (msg) => {
  // msg: { from, to, appId, channel, data(Uint8Array), meta, reliable, large, via, seq, receivedAt }
});

await game.send(bobId, bytes, {
  channel: "state",          // 默认 "default"
  reliable: true,            // 默认 true；false 时不等 ACK 立即返回，底层仍可靠有序
  meta: { region: "north" }, // 普通对象，与 data 同帧；没有则 null
});

// 大消息：≤1 MiB，自动按 64 KiB 分片 + 接收端重组 + 端到端 ACK
const receipt = await game.sendLarge(bobId, bigBytes, {
  channel: "map",
  meta: { name: "map.bin" },
  timeout: 30000,            // 总超时，默认 30s
  signal: controller.signal, // 可选 AbortSignal
  onProgress: ({ sent, total, percent, chunksSent, chunksTotal, bytesPerSecond }) => {},
});
// receipt = { id, bytes, chunks, acked: true }

const { owner, release } = await game.claim(); // 跨标签页互斥（Web Locks）
const waiting = await game.claim({ wait: true });
game.on("owner", ({ owner }) => {});
game.release();

game.broadcast(payload, { meta }); // 本机同 app 其他标签页
game.on("tab", (msg) => {
  // msg: { fromTab, data, meta, receivedAt }
});

const solo = user.openApp("my-game", { tabs: "single" }); // 打开即排队 claim

game.limits.maxMessageBytes;      // 16384（data + meta）
game.limits.maxLargeMessageBytes; // 1048576（data + meta）
game.close();                // 清理监听、退订 appId、释放 owner，不关 user 会话
```

- `payload` 接受 `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` / `string` /
  普通对象（JSON 编码）；接收端始终拿到 `Uint8Array`。
- `meta` 是普通 JSON 对象（UTF-8 最多 16 KiB），和 data 一起原子发送，不 base64。
- 上限 16 KiB（data + meta 合计）；超出抛 `code: "message-too-large"`，
  不拆分、不截断。应用级帧格式见 `app/app-frame.js` 头注释。
- `sendLarge()` 上限 1 MiB（data + meta），应用层按 64 KiB 分片（NAPL 帧），
  接收端 Core 重组完成后只触发一次 `message`（`msg.large === true`），并向发送端回
  ACK；`sendLarge()` 在该 ACK 后 resolve。`onProgress` 按已 ACK 的分片推进，
  失败/取消/超时抛 `transfer-timeout` / `transfer-aborted`。
  分片丢包由 `PeerSession` 自动重传；整包失败默认由调用方决定是否重试。
- RTC 链路层会把超过当前 `SCTP maxMessageSize` 的帧再切成 DataChannel 安全大小的
  分片并在对端重组（`RtcLeader`），因此上层 64 KiB 分片在现代浏览器上可安全传输。
- `reliable: false` 第一版不等 ACK 即返回，但底层仍走现有可靠有序会话
  （不会丢包，也不消除队头阻塞）；真正不可靠帧留待协议层改造。
- 多标签页：默认所有 `openApp(appId)` 的标签页各收一份；`claim()` 后
  只有 owner 收远端 `message`，其他标签页通过 `on("tab")` 收 `broadcast`。
  owner 关闭/释放后由排队的 claimant 接管，没有排队者则恢复全标签页接收。
- `openApp(appId, { tabs: "single" })` 内部自动 `claim({ wait: true })`；
  Web Locks 不可用时退回当前上下文单活（无跨标签页互斥）。
- `game.close()` 只清理本应用；`user.close()` 会关闭全部应用服务。
- 第一版不包含流式 `stream` / 真正不可靠传输；`sendLarge` 已支持 64 KiB 分片大消息。

### Store 语义（与 5.0 一致的部分）

- 记录带单调 `version`，合并时优先更高版本；支持 tombstone 删除、`queryPage` 游标分页、
  `errors/partial`、`response-too-large` 自动降 limit 重试
- 全序 `updatedAt DESC → id DESC → authorId ASC`；游标含 `authorId`，
  跨作者同毫秒同 id 不再丢记录
- `from` 是**实际询问的节点**，`authors` 只接受这些作者的签名（默认等于
  `from`）。查询失败或超时的节点进入 `errors`，其他节点仍返回，结果 `partial: true`
- **差异**：查询应答由账号内唯一的 Responder（Worker）完成，多标签页不再
  重复应答；`ServiceStore` 的"换一条 Relay 重试"已删除（runtime 层
  failover 覆盖）

## 安全模型

- **链路层握手**：每对远端一层 `SecureLink`。一次性 ECDH P-256 临时密钥 +
  16 字节 nonce，hello 用长期身份私钥签名；会话密钥 =
  `HKDF(ECDH, salt=双方 nonce, info=双方临时公钥)`。
- **整帧加密**：PeerSession 的完整帧（含 16 字节头）一起 AES-GCM。中继改
  seq/ack/type 都会解密失败。
- **密钥轮换**：对端重建会话送来新 hello（新临时公钥）→ 校验签名后就地
  换密钥并通知上层 `resync()`。同一对端出现过的临时公钥不会被再次接受
  （Core 维护 hello 重放缓存），中继无法用旧 hello 打断新握手。
- **auth 域分离**：客户端签名 `"noneos-peer-auth-v1|" + challenge`（见
  `auth.js`）。没有前缀时，恶意中继可让客户端对任意字符串产生身份签名，
  进而伪造 Store 记录/卡片。服务端 `server/relay/src/auth.rs` 同步验签。
- **公钥自证 + TOFU pin**：`userId == sha256(publicKey)`；Core 在
  `nos-peer-pins` 空间做 pin，中继返回不同公钥直接拒绝。
- **发现层仍可被中继操纵**：appId → userIds 由中继应答。拿到 userId 后的
  链路是自证的，但"这个 userId 是不是你要找的人"需要应用层确认。
- **仍然做不到**：中继可以拒绝服务、延迟、只转发一部分；也能看到谁和谁
  通信、时间与大小。匿名性不在模型内。

## 身份与私钥的说明

私钥以可导出 JWK 字符串保存在 `nos/storage`（`nos-peer-identity` 空间），
页面与 Worker 各持有一份。这与整个 nos 的 origin 信任模型一致；升级为
non-extractable CryptoKey（可结构化克隆进 Worker 且不可导出）在路线图中。

## 测试

```bash
node --test tests/peer/*.node.test.mjs   # 或 npm run test:peer
cargo test --manifest-path server/relay/Cargo.toml  # 或 npm run test:relay
```

## 关于 Core 的拆分

`PeerCore` 只保留会话编排与端口协议；更底层的两块独立演化：

- `RelayPool`：transport 生命周期、指数退避（复用同一 entry，退避链不会断）、
  探测评分——不感知会话，transport 意外关闭时通过 "closed" 事件交给 Core
  决定候选链路切换与会话去留；
- `RtcCoordinator`：RTC 代理的申请/挂载/撤离状态机（含 leader 切换时的
  整体撤离与重建），真正的 PC 在 leader 标签页。
