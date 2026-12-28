# Peer 互联 API（5.1）

5.1 用 `PeerUser + PeerClient + PeerCore` 实现用户互联。
5.0 的 `PeerRuntime` / `RelayNode` / `PeerHub` / `PeerDirectory` 已删除，
能力并入 `PeerUser` 与账号级 `PeerCore`。

## 分层

```text
PeerUser / Peer（页面，业务门面）
  └─ PeerClient（页面侧 RPC + 事件；无 SharedWorker 环境自动页面内降级）
       └─ PeerCore（账号级 SharedWorker）
            ├─ RelayPool：多条 Relay 连接（认证 / mux / RTT 探测 / 指数退避重连 / 服务重注册）
            ├─ 每 peer 一个 PeerSession（seq 空间全局唯一）
            │    └─ SecureLink（握手 + 整帧 AEAD；多候选链路 + 密钥轮换）
            │         ├─ RelayMux → WebSocketTransport × N
            │         └─ RtcProxyLink → leader 标签页的 RTCPeerConnection
            └─ StoreResponder（账号内唯一的查询应答方）

FakeLink / createFakeRelay 只用于测试，位于 tests/peer/helpers/。
```

- 关键语义：**一 peer 一会话**。多条 Relay 与 RTC 只是会话的候选链路，
  failover = 切换主链路 + 原 seq 重发，接收端去重，没有跨 Relay 重复投递。
- 一个账号一个 SharedWorker，名字恒为 `noneos-peer-${account}`；重连只在
  Core 内重建 transport，不会新建 Worker。
- RTC 只能在 Window：PC 由 leader 标签页的 `RtcLeader` 托管，Core 的
  `RtcCoordinator` 通过端口转发信令与帧；没有 TURN，RTC 失败自动留在 WS。
  `PeerUser.ensure(account, { rtcConfig })` 可配置 STUN/TURN；
  `connect(relay, { rtc: false })` 关闭自动升级（仍可 `user.requestRtc(peerId)` 按 peer 开启）。
- 会话彻底重建时 SecureLink 用新临时密钥重握手；对端检测到轮换即调用
  `PeerSession.resync()` 重置两侧序号空间。

## 身份

`PeerIdentity` 是身份领域对象，只负责密钥、`userId` 和签名：

```js
import { PeerIdentity } from "/nos/peer/index.js";

const local = await PeerIdentity.ensure("default");  // 账号显式传入（口径与 PeerUser 一致）
const work = await PeerIdentity.ensure("work");     // 同一域名下的另一个账号
const same = await PeerIdentity.fromKeys(local.toJSON());
const publicOnly = PeerIdentity.fromPublic({ userId, publicKey });

// local.id / local.userId = SHA-256(publicKey base64) hex
// local.publicKey / local.privateKey（base64 JWK 字符串）
const signature = await local.sign("message");
```

身份按账号名保存在 `nos/storage` 的 `nos-peer-identity` 空间：有则复用，没有才创建。
口径约定：**账号始终显式传入**。底层 `PeerIdentity.ensure(account)` 的参数技术上可省略（默认 `default`，仅为兼容保留），但文档与业务代码一律显式写账号；业务入口 `PeerUser.ensure(account)` 的 account 必填。

### 三个概念

| 概念 | 作用 | 是否离开本机 |
|---|---|---|
| `account` | 本机账号槽，用来定位保存的私钥；`default` / `work` | 否 |
| `userId` | 由公钥哈希得到的稳定公开身份 | 是 |
| `card` | 独立 PeerProfile 保存的公开资料：userId、publicKey、名字、简介、头像、签名 | 是（会话建立后交换） |

`account` 不是用户名，也不能用 `card.name` 代替：卡片名字会变、可能重复，而且收到远端卡片时还没法用它定位本机私钥。

## PeerProfile（卡片）

`PeerIdentity` 不持有 card；卡片由 `PeerProfile` 管理，`PeerUser` 持有 profile：

```js
await user.updateCard({
  name: "林墨",
  bio: "正在用 NoneOS Core 做一个去中心化应用。",
});
console.log(user.card.toJSON());
```

- `user.card`：当前 PeerCard，序列化后包含 `userId` / `publicKey` / `name` / `bio` / `avatar` / `updatedAt` / `signature`；`userId` 必须等于 `SHA-256(publicKey)`
- `user.card.toJSON()`：自包含卡片对象，可直接 `PeerCard.verify(card)`；`await PeerCard.userId(card)` 用于重新推导 userId
- `user.updateCard(patch)`：更新、用 identity 签名、持久化，并在连接时同步会话
- `PeerCard.sign(identity)` / `PeerCard.verify(card)`：卡片可以依赖身份签名，身份不反向依赖卡片
- `user.identity.card` **不存在**；`user.identity` 只有密钥、userId、账号和签名
- `PEER_PROFILE_APP_ID` / `PEER_PROFILE_COLLECTION`：标准 Profile Store
- `user.disconnect(relay)` / `user.reconnect(relay)`：单条 Relay 生命周期；意外断线由 Core 指数退避自动重连（500ms 起步，30s 封顶）并重注册已 serve 的服务
- `peer.ping()`：端到端 RTT；`peer.rtt` / `peer.transport` 暴露当前链路指标
- `PeerCredential.issue({ issuer, subjectId, data })`：签发自带 `issuerPublicKey` / `signature` 的凭证对象；`PeerCredential.verify(credential)` 只验证公钥归属、签名和篡改，业务字段由应用解释
- 卡片是公开资料，不包含私钥；会话建立后自动交换；Core 会拒绝 `userId` 与连接身份不一致或签名无效的卡片

## PeerUser（推荐入口）

`PeerUser` 是本地用户聚合根：identity + Store + 服务 + 连接。

```js
import { PeerUser } from "/nos/peer/index.js";

const user = await PeerUser.ensure("my-app");
await user.connect("ws://localhost:8081");
await user.connect("ws://localhost:8082"); // 多条 Relay

const bob = user.peer(remoteUserId);
const receipt = await bob.sendText("hello"); // ACK 后 resolve
const rtt = await bob.ping();

user.on("message", (message) => {
  console.log(message.from, message.text, message.via); // relay / rtc
});

const blog = await user.openApp("noneos-blog");
await blog.serve();

const peers = await user.services.find("noneos-blog", { limit: 20 });
```

- `user.openApp(appId)` 每个 appId 只创建一个 `PeerService`（兼容别名 `user.store.open`）
- `serve()` 由 Core 累积声明并在重连后自动重注册；`find()` 合并多条 Relay 并去重
- 某条 Relay 失效时 Core 自动切换候选链路；`peer` 句柄本身不变
- Relay 定期做轻量 RTT 探测，`await user.relayStats()`（异步方法）/ `user.probeNow()` 查看或触发；发送按 EWMA 延迟和失败率选路
- 多个 `appId` 的 `openApp()` 只创建应用服务句柄，不各建连接
- `user.close()` 关闭所有连接
- 页面 pagehide 注销端口；pageshow 探活失败自动重建 Worker 并重连

## 应用级实时消息（openApp）

`openApp(appId)` 在 Store 之外提供应用级实时通道；复用同一个 `PeerSession`，
Core 按 `appId` 订阅定向投递（不进入裸 `user.peer()` 的 message）。

```js
const game = user.openApp("my-game");

game.on("message", (msg) => {
  // msg: { from, to, appId, channel, data(Uint8Array), meta, reliable, large, via, seq, receivedAt }
});

await game.send(bobId, bytes, {
  channel: "state",          // 默认 "default"
  reliable: true,            // 默认 true；false 时不等 ACK 立即返回（底层仍可靠有序）
  meta: { region: "north" }, // 普通 JSON 对象，与 data 同帧；没有则 null
});

// 大消息：≤1 MiB，自动 64 KiB 分片 + Core 重组 + 端到端 ACK
const receipt = await game.sendLarge(bobId, bigBytes, {
  channel: "map",
  meta: { name: "map.bin" },
  timeout: 30000,
  signal: controller.signal,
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

- 没有 `game.peer()` / `sendJson` / `stream`。
- `payload` 支持 `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` / `string` /
  普通对象（JSON 编码）；接收端始终是 `Uint8Array`。
- `send()` 上限 16 KiB（data + meta 合计），超出抛 `code: "message-too-large"`，不拆分不截断。
- `sendLarge()` 上限 1 MiB（data + meta 合计），内部按 64 KiB 分片（NAPL 帧）；
  接收端 Core 重组后只触发一次 `message`（`msg.large === true`）并回 ACK，
  `sendLarge()` 在收到该 ACK 后 resolve。`meta` 同样支持（UTF-8 最多 16 KiB），
  只随 begin 帧发送一次。进度事件在 `onProgress` 回调中按已 ACK 字节推进；
  `signal` 取消或 `timeout`（默认 30s）超时分别抛 `transfer-aborted` /
  `transfer-timeout`；分片级丢包由 `PeerSession` 自动重传，整包失败默认由调用方重试。
- RTC `RtcLeader` 会在帧超过协商的 `SCTP maxMessageSize` 时做链路层分片/重组
  （fallback 16 KiB），保证 64 KiB 应用分片跨浏览器安全。
- 多标签页：默认所有打开该 app 的标签页各收一份；`claim()` 后只有 owner 标签页收远端
  `message`，其他标签页通过 `on("tab")` 收 `broadcast`。owner 关闭/释放后由排队 claimant
  接管，没有排队者恢复全标签页接收。
- `tabs: "single"` 内部自动 `claim({ wait: true })`；Web Locks 不可用时退化为单上下文。
- 帧格式：二进制 NAPP 信封（appId/channel/meta/data，`__noneosApp` 与 Store 协议隔离）；
  实现见 `nos/peer/app/app-frame.js` / `app-realtime.js`。
- 真实不可靠传输、流式 `stream` 留待后续；`reliable:false` 仍走现有可靠有序会话。

## Store（存量数据 MVP）

```js
const blog = await user.openApp("noneos-blog");
await blog.serve(); // 仅服务提供者需要

const posts = blog.store.collection("posts");
await posts.put({ title: "Hello", body: "..." }, { id: "hello" });

const authors = await blog.find();
const feed = await blog.store.query({
  from: authors,
  collection: "posts",
  limit: 20,
  since: 0,
});
```

- `serve()` 不自动声明；多次调用由 Core 累积（Relay 端整体替换）
- `put` 写入本地 `nos/storage` 并签名，记录带单调 `version`
- 排序与游标全序：`updatedAt DESC → id DESC → authorId ASC`；游标含 `authorId`，跨作者同毫秒同 id 不丢记录
- `queryPage` 返回 `{ records, nextCursor, errors, partial }`
- `queryPage({ concurrency, maxResponseBytes })` 限制并发作者数与总响应预算（默认 8 / 4MB）
- `queryPage({ from, authors })`：`from` 是"向谁要"，`authors` 是"只接受谁的签名"（默认 = `from`）
- 返回记录必须验签通过且 `authorId ∈ authors`；响应只接受请求目标 peer
- `version` 优先、`updatedAt` 其次做合并；`updatedAt` 非法或超前 24h 的记录会被丢弃
- 单条响应超过 512KB 返回 `response-too-large`，`queryPage` 自动降低 `limit` 重试
- `delete` 写入 tombstone；`includeDeleted: true` 用于同步
- `queryPage` 的 `from` 是实际询问的节点，`authors` 是接受的作者集合（默认等于 `from`）；某个 from 离线会进入 `errors`，其他节点仍返回且 `partial:true`。`query` 是 `queryPage` 的记录别名
- **应答唯一**：Store 查询由账号内唯一的 `StoreResponder`（Worker 内）应答，多标签页不再重复应答
- 写入需要带私钥的身份；暂不包含实时订阅和删除恢复

## 低层 PeerSession

```js
import { PeerSession } from "/nos/peer/protocol/session.js";
import { RelayMux } from "/nos/peer/protocol/mux.js";
import { WebSocketTransport } from "/nos/peer/protocol/transport.js";
import { authenticateTransport } from "/nos/peer/auth.js";

const transport = new WebSocketTransport("ws://localhost:8081");
await transport.connect();
await authenticateTransport({ transport, identity });

const mux = new RelayMux({ transport, localId: identity.userId });
const session = new PeerSession({ link: mux.link(remoteUserId) }).start();

const result = await session.send(bytes); // { seq, acked, attempts }
session.onClose(({ reason }) => console.log("closed:", reason));
session.onMessage((payload, meta) => {});
session.replaceLink(nextLink); // 换链路时重发未确认消息
session.close();
```

- 所有消息都是可靠消息；ACK 超时重传 `maxRetries` 次。旧版 `reliable:false` 已移除（不可靠帧会卡死重排窗口）。
- `resync()` 在密钥轮换后由 Core 调用：丢弃未确认发送、重置两侧序号。

## 服务端

```bash
npm run relay -- --port 8081
# 持久化离线信箱
npm run relay -- --port 8081 --mailbox ./mailbox.json
npm run test:relay
```

- 连接后先做 ECDSA 挑战应答；客户端签名 `"noneos-peer-auth-v1|" + challenge`（域分离，防签名 oracle），服务端 `auth.rs` 同步验签。
- 公钥查询 / 服务发现使用文本控制帧；`service-lookup` 支持 `limit`，客户端 Core 会按 limit 合并去重。
- 离线信箱默认内存，`--mailbox` 使用 JSON 文件持久化。

## 链路加密（SecureLink）

- 握手：双方各生成一次性 ECDH P-256 临时密钥 + 16B nonce，hello 用身份私钥签名
- 密钥：`HKDF(ECDH(临时密钥), salt=双方 nonce, info=双方临时公钥)`
- 数据：整个 `PeerSession` 帧（含 seq/ack 头）做 AES-GCM
- 密钥轮换：对端重建会话送来新 hello（新临时公钥）→ 验签后就地换密钥 + `resync()`；同一对端出现过的临时公钥不会被再次接受（hello 重放缓存），中继无法用旧 hello 打断新握手
- 公钥：`lookup` 结果校验 `userId == sha256(publicKey)`，Core 再做 TOFU pin（`nos-peer-pins`）
- 中继只能看到 mux `from/to` 与密文；改头、伪造 ACK、跨会话重放都会失败

**剩余边界**：服务发现由中继应答，恶意中继可以替换返回的 userId；拿到 userId 后的链路是自证的，但"这个 userId 是不是你要找的人"需要应用层/带外确认。中继仍可拒绝服务、延迟、选择性转发，也能看到通信元数据；单中继无法根治审查。链路是会话绑定的——中继信箱里上一会话的密文帧在新会话无法解密，离线实时消息暂不保证，离线数据请用 Store。

## 限制

- 真实 RTC/SharedWorker 需要浏览器环境；无 SharedWorker 环境（iOS Safari）自动页面内降级。Node 测试使用 `tests/peer/helpers/fake-link.js` 与 `fake-relay.js`。
- 没有 TURN；RTC 失败回退 WS。跨对称 NAT 需在 `PeerClient` 的 `rtcConfig` 配置自有 TURN。
- 中继可见通信元数据，也可拒绝服务；匿名/抗审查不在当前模型内。
- 私钥以可导出 JWK 保存在 IndexedDB；non-extractable CryptoKey 在路线图中。

## Store 测试注入与限制

`PeerService` / `ServiceStore` 接受可选的 `storage`，`StoreCollection` 通过 service 上的 `storage` 读取：

```js
const store = new ServiceStore(node, appId, { storage: memoryStorage });
```

生产默认仍使用 `nos/storage`（`nos-peer-store`）。Store 查询会跳过签名损坏的记录；`queryPage()` 还会校验 `authorId ∈ authors`，`get()` 校验返回记录确实属于请求的 appId / collection / id / authorId。

实现要点（改 Store 前先看）：

- `store-local.js` 是签名载荷、`version`、全序与游标的唯一来源；`put` / `delete` / `verifyRecord` / 排序必须共用。
- 本地记录写"顺序索引"（`order:` / `del:`），查询只按索引取一页再读记录；索引缺失时自动重建（`order-ready` 标记）。
- 响应大小由应答方按 `MAX_STORE_RESPONSE_BYTES`（512KB）检查；客户端整页降低 `limit` 重试。
- `services.find(appId, { limit = 10 })` 默认最多返回 10 个；`limit` 从页面到 Relay 端到端生效。
