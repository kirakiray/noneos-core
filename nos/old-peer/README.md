> ⚠️ **历史参照（5.0）**：本目录是 5.1 重写前的实现，仅作迁移对照，
> 不参与打包（`scripts/lib/pack-filter.js` 排除）与运行时。
> 5.1 文档见 [nos/peer/README.md](../peer/README.md)。

# nos/peer（5.0）

5.0 用户互联重写：业务入口 `PeerUser` + `PeerRuntime`（多 Relay）+ `Peer`（远端用户）+ `RelayNode`（单条 Relay）；`RtcNode` / `PeerSession` 是内部实现。

## 文件

| 文件 | 作用 |
|---|---|
| `emitter.js` | 轻量事件发射器（浏览器 / Node 共用） |
| `accounts.js` | 账号名规范化（默认 `default`） |
| `card.js` | `PeerCard`：随身份保存、连接时交换的公开资料卡片 |
| `credential.js` | `PeerCredential`：自带公钥和签名、可独立验证的凭证对象（权限 / 勋章 / 关注 / 设备配对） |
| `framing.js` | 16 字节二进制帧（version/type/flags/seq/ack/length） |
| `reorder-buffer.js` | 接收端重排、去重、窗口控制 |
| `outbox.js` | 发送端未确认队列（当前内存实现） |
| `session.js` | `PeerSession`：seq/ACK/重传/交付 |
| `links/secure-link.js` | 链路层握手 + 整帧 AEAD（临时 ECDH、HKDF、防重放） |
| `relay/mux.js` | 一条 Relay 连接上按 from/to 复用多个 peer 帧 |
| `relay/websocket-transport.js` | WebSocket 二进制传输（WebTransport 后续实现同一接口） |
| `hub/hub.js` | `PeerHub`：SharedWorker 内的 PeerSession、标签页广播、SecureLink 装配 |
| `hub/shared-worker.js` | SharedWorker 入口 |
| `hub/client.js` | 页面侧 `PeerHubClient`（MessagePort RPC + leader RTC 绑定） |
| `hub/rtc-proxy-link.js` | SharedWorker 内把帧代理给 leader 标签页 |
| `rtc/leader.js` | leader 标签页内的 RTC：每个 peer 一个 RTCPeerConnection、DataChannel、SDP/ICE |
| `rtc/node.js` | `RtcNode`：runtime 内部 RTC 协调器，每个 peer 只向一条 Relay 请求 RTC |
| `identity.js` | ECDSA P-256 身份；`userId = SHA-256(publicKey)` |
| `peer-identity.js` | `PeerIdentity`：身份领域对象（密钥 / 账号 / 卡片） |
| `peer.js` | `Peer` / `PeerMessage` / `MessageReceipt`：远端用户句柄 |
| `directory.js` | `PeerDirectory`：appId 服务发现，返回 `Peer` 对象 |
| `relay-node.js` | `RelayNode`：一条 Relay 连接（认证 / mux / 服务发现），不持有 Peer |
| `user.js` | `PeerUser`：本地用户聚合根（identity + store + cache + 多连接） |
| `runtime.js` | `PeerRuntime`：多 Relay、Peer 句柄、选路/重连、服务聚合，内部 RtcNode |
| `store.js` | `ServiceStore` / `PeerService`：存量数据记录、签名、拉取（Store MVP） |
| `store-record.js` | Store 记录公共工具：签名载荷、版本/时间比较、时钟偏差校验 |
| `store-share.js` | 缓存转发合并（版本优先去重、TTL 新鲜度） |
| `auth.js` | 连接认证：签名服务端 challenge，`ready` 后才建立 mux |
| `public-keys.js` | 已认证连接上的公钥查询，校验 `userId == sha256(publicKey)` |
| `services.js` | appId 服务声明/发现 |
| `identity-store.js` | 身份持久化（nos/storage） |

## API

```js
import { PeerSession } from "/nos/peer/session.js";
// FakeLink 只在测试里使用，放在 tests/peer/helpers 下，不随 nos 发布
import { createFakeLinkPair } from "/tests/peer/helpers/fake-link.js";

const [a, b] = createFakeLinkPair();
const sender = new PeerSession({ link: a }).start();
const receiver = new PeerSession({ link: b }).start();

receiver.onMessage((payload, { seq }) => console.log(seq, payload));
await sender.send(new TextEncoder().encode("hello"));
```

`send(data, { reliable })`：可靠消息返回的 Promise 在对端 ACK 后 resolve；`reliable:false` 只保证交给链路。

`ping({ timeout })`：发送 PING/PONG，返回当前链路 RTT；`session.rtt` 保存最近一次结果。
`replaceLink(link)`：切换底层链路，并按原 seq 重发所有未确认消息；接收端按 seq 去重。
`onClose(handler)`：会话关闭（心跳超时/链路关闭/主动 close）时触发一次，`handler({ reason })`。

## PeerUser（推荐入口）

`PeerUser` 是本地用户聚合根，数据、缓存、服务和连接都跟着它走：

```js
import { PeerUser } from "/nos/peer/index.js";

const user = await PeerUser.ensure("my-app");
await user.connect("ws://localhost:8081");
await user.connect("ws://localhost:8082");

const blog = await user.store.open("noneos-blog");
await blog.serve();

await blog.collection("posts").put(payload, { id });
```

- `user.identity` 是密钥/卡片，`user.id` 是 userId
- `user.store.open(appId)` 每个 appId 只创建一个 `PeerService`
- `user.services.find(appId, { limit })` 合并多条 Relay 并去重；默认最多返回 10 个，Relay 端也会按 limit 截断
- `user.connect()` 可以连接多条 Relay
- Relay 会定期做轻量 RTT 探测；`user.relayStats` 查看延迟/失败率，`user.probeNow()` 立即探测
- `send()` / `ping()` 在多个连接间优先选择评分更好的路径；`peer(id)` 返回 runtime 级句柄，不绑定某条 Relay；评分是 Relay RTT 的 EWMA，不是 RTC 往返延迟
- `message.via` 表示这条消息实际选择的链路（`relay` / `rtc`）；`message.from` 是发送方 userId
- 一个账号一个 SharedWorker（`noneos-peer-${account}`）；Worker 内部每条 Relay 一个 `PeerHub` / WebSocket，同账号的多标签页共享同一份身份和连接；需要自定义时传 `name`
- 当前阶段 `PeerSession` 仍按 Relay 一份；一个 peer 一份 session 的合并留到下一阶段
- 多个 `appId` 的 `user.store.open(appId)` 只创建应用服务，不会各建连接；底层共用同一个 `PeerRuntime` / `PeerSession`，消息按 appId 分流
- `user.disconnect(relay)` 关闭单条 Relay；`user.reconnect(relay)` 手动重连（返回新的 `RelayNode`）
- Relay 意外关闭时，Runtime 按指数退避自动重连（500ms 起，最大 30s），重连后重新声明 `serve()` 过的 appId
- `peer.ping()` 通过当前 PeerSession 测端到端 RTT；`peer.rtt` / `peer.transport`（relay / rtc）
- 会话因心跳/链路抖动关闭后，Hub 会清理 session/link 并广播 `peer-close`；下一次 `send` 自动重建会话，`Peer` 会从 closed 重新打开
- RTC 默认使用 Google（`stun.l.google.com:19302`）和 Cloudflare（`stun.cloudflare.com:3478`）STUN；可通过 `hubOptions.rtcConfig` 替换或追加 TURN
- Store 请求失败会在另一条可用 Relay 的 Peer 上重试一次

`PeerIdentity` 只负责加密身份；`RelayNode` 是一条 Relay 连接；`PeerRuntime` 管理多条 Relay 和 Peer 句柄。普通业务优先用 `PeerUser`。

## 三个概念

| 概念 | 作用 | 是否离开本机 |
|---|---|---|
| `account` | 本机账号槽，用来定位保存的私钥；`default` / `work` | 否 |
| `userId` | 由公钥哈希得到的稳定公开身份 | 是 |
| `card` | 随身份保存的公开资料：userId、publicKey、名字、简介、头像、签名 | 是（会话建立后交换） |

`account` 不是用户名，也不能用 `card.name` 代替：卡片名字会变、可能重复，而且收到远端卡片时还没法用它定位本机私钥。

## 身份卡片

默认账号首次创建时，卡片名会生成类似 `探索者 88DB` 的唯一名称（取 userId 前 4 位）。

每个 `PeerIdentity` 自带一张公开卡片 `identity.card`，随身份一起持久化：

```js
const identity = await PeerIdentity.ensure("work");

await identity.updateCard({
  name: "林墨",
  bio: "正在用 NoneOS Core 做一个去中心化应用。",
  avatar: "",
});

console.log(identity.card.name);
console.log(identity.card.toJSON());
// {
//   userId, publicKey,
//   name, bio, avatar, updatedAt,
//   signature
// }
```

卡片自带公钥和签名，收到后可以独立验证：

```js
import { PeerCard } from "/nos/peer/index.js";

const card = identity.card.toJSON();
await PeerCard.verify(card); // true
// 或者：identity.card.verify()

// userId === SHA-256(publicKey)
// 签名覆盖 userId + publicKey + 资料字段
// 需要从公钥重新推导时：await PeerCard.userId(card)
```

卡片只包含公开资料，不包含私钥。PeerSession 建立后（通常首次发送消息时）会自动交换卡片；Hub 收到卡片后会校验签名和 `userId`，不通过则丢弃：

```js
const me = await PeerUser.ensure("work");
const bob = me.peer(remoteId);

bob.card;                    // 对方的 PeerCard，可能先为 null
bob.on("card", (card) => {   // 收到/更新时触发
  console.log(card.name);
});

await me.updateCard({ name: "新的名字" });
```

## 安全模型（v2 链路）

- **链路层握手**：每个远端 peer 的链路包一层 `SecureLink`。双方各生成一次性 ECDH P-256 临时密钥 + 16 字节 nonce，hello 用长期身份私钥签名；会话密钥 = `HKDF(ECDH(临时密钥), salt=双方 nonce, info=双方临时公钥)`。
- **整帧加密**：`PeerSession` 的完整帧（含 16 字节 seq/ack/type 头）一起做 AES-GCM。中继只能看到 mux 的 `from/to` 和密文，改头、伪造 ACK、改 seq 都会解密失败；旧会话的帧在新会话也解不开。
- **公钥自证 + pin**：`public-keys.js` 校验 `userId == sha256(publicKey)`；SharedWorker 在 `nos-peer-pins` 空间做 TOFU pin，中继之后返回不同公钥直接拒绝。
- **低层用法**：`PeerHub` 强制要求 `identity`（含私钥）和 `resolvePublicKey`，不存在裸链路模式。业务请用 `PeerUser` / `PeerRuntime` / `RelayNode`。
- **发现层仍可被中继操纵**：服务发现（appId → userIds）仍由中继应答，恶意中继可以把结果换成自己的 userId。拿到 userId 后的链路是自证的（hash + 签名），但“这个 userId 是不是你要找的人”需要应用层或带外确认。
- **会话绑定的副作用**：中继信箱里上一会话的密文帧在新会话里无法解密，会被丢弃；离线实时消息暂不保证。离线数据请用 Store（签名记录 + cache），持久化 Outbox / 信箱信封留待后续。
- **仍然做不到**：中继可以拒绝服务、延迟、只转发一部分；也能看到谁和谁通信、时间与大小。单中继无法根治审查，匿名性不在模型内。

## Profile Store：持久化卡片

会话交换的 `peer.card` 是实时来源；需要离线、可转发、可查询时，用现有 Store API 发布卡片：

```js
import {
  PEER_PROFILE_APP_ID,
  PEER_PROFILE_COLLECTION,
} from "/nos/peer/index.js";

const profile = await user.store.open(PEER_PROFILE_APP_ID);
await profile.serve();

await profile.store.collection(PEER_PROFILE_COLLECTION).put(
  user.card.toJSON(),
  { id: user.id },
);
```

读取某个作者：

```js
const record = await profile.store.get(
  authorId,
  PEER_PROFILE_COLLECTION,
  authorId,
);

const card = record?.payload;
await PeerCard.verify(card); // true
```

- 卡片本身就是自签名对象，Store 记录再提供作者签名、版本与缓存
- `profile.store.cache.sync()` / `cache.share()` 可用于离线读取和转发
- `peer.card` 仍然保留，作为会话建立后的快速来源
- 应用自己决定是否 `serve()` Profile；核心不强制所有用户声明这个服务

## PeerCredential：可验证凭证

`PeerCredential` 是自包含的凭证对象。业务字段全部放在自定义 `data` 里：

```js
import { PeerCredential } from "/nos/peer/index.js";

const credential = await PeerCredential.issue({
  issuer: user.identity,
  subjectId: recipientId,
  data: {
    appId: "noneos-blog",
    scopes: ["post:write", "badge:gold"],
    views: 3,
  },
});

await PeerCredential.verify(credential); // true
```

对象包含 `issuerId`、`issuerPublicKey`、`subjectId`、`data`、`issuedAt` 和 `signature`。验证方直接用对象内的公钥验签，不需要先拿到发行者卡片。

`verify()` 只检查公钥归属、签名和是否被篡改，不解释 `data` 中的权限、过期时间等业务字段；这些由应用层判断。

## RelayNode 与 PeerRuntime（底层/单连接）

```js
import { PeerUser, RelayNode } from "/nos/peer/index.js";

const me = await PeerUser.ensure("my-app");

const relayNode = new RelayNode(me);
await relayNode.connect({ relay: "ws://localhost:8081" });

const bob = me.peer(bobId);       // Peer 归 runtime 管
await bob.sendText("hello");      // 自动用这条 Relay，必要时升级 RTC
```

- `new RelayNode(me)` 会自动纳入 `me.nodes`，`me.peer/updateCard/close` 都能管到它；默认复用该账号的 SharedWorker；
- `relayNode.send(peerId, data)` **数据帧强制走这条 Relay**（即使该 peer 的会话已经升级 RTC）；业务优先用 `me.peer(peerId).send...`，由 runtime 自动选 Relay/RTC
- `RelayNode` 只负责一条 Relay：认证、mux、服务发现、Relay 数据；不持有 Peer；
- `relayNode.close(reason, { reconnect: true })` 会断开当前连接并让 runtime 自动重建；默认 `close()` 表示永久关闭；
- `PeerRuntime` 管理多条 Relay、Peer 句柄、按 RTT 选路、断线重连和服务聚合；
- `RtcNode` 是 runtime 内部单例：每个 peer 只向一条 Relay 请求 RTC，避免多 Relay 重复建 PC；真正的 PC 在 leader 标签页；
- `me.connect({ relay })` 是 `new RelayNode(me).connect(...)` 的托管语法糖，返回 `RelayNode`；
- `PeerRuntime` Event：`peer` / `message` / `card` / `state` / `error` / `close`；`Peer` 的 event：`message` / `card` / `state` / `error`；
- `Peer.state`：`idle` → `connecting` → `open` → `closed`；
- 账号由 `PeerUser.ensure(account)` 决定，`RelayNode` 从 owner 继承，不再有默认账号；
- 同一账号下可用不同 `name` 创建多个独立 RelayNode；`me.connect` 会自动带序号。

## Store（存量数据 MVP）

存量数据模式：作者把记录写入本地 `nos/storage`，读者按需通过 PeerSession 拉取、验签。

```js
// 作者：声明服务并写入本地
const blogB = await nodeB.services.open("noneos-blog");
await blogB.serve();

const posts = blogB.store.collection("posts");
await posts.put(
  { title: "第一篇文章", body: "……" },
  { id: "first-post" },
);

// 读者：发现作者并拉取
const blogA = await nodeA.services.open("noneos-blog");
const authors = await blogA.find();

const feed = await blogA.store.query({
  from: authors,
  collection: "posts",
  limit: 20,
  since: 0,
});

const one = await blogA.store.get(authors[0].id, "posts", "first-post");

// 分页：按 updatedAt DESC, id DESC 稳定排序
const page1 = await blogA.store.queryPage({
  from: authors,
  collection: "posts",
  limit: 2,
});
const page2 = await blogA.store.queryPage({
  from: authors,
  collection: "posts",
  limit: 2,
  cursor: page1.nextCursor,
});

// 删除：写入 tombstone，不物理删除
const tombstone = await posts.delete("first-post");

// 同步端可以拿到 tombstone
const all = await blogA.store.queryPage({
  from: authors,
  collection: "posts",
  includeDeleted: true,
});

// 读者缓存：先同步，再按需读取；与远端查询分开
await blogA.store.cache.sync({
  from: authors,
  collection: "posts",
});

const cached = await blogA.store.cache.queryPage({
  from: authors,
  collection: "posts",
  limit: 20,
});

// 让 B 可以把自己的缓存转发给其他读者
await blogB.store.cache.share({
  from: [authorA.id],
  collection: "posts",
  ttl: 60 * 60 * 1000,
});
```

- `services.open(appId)` 返回 `PeerService`，不会自动声明；提供者调用 `serve()`。多次 `serve()` 会累积声明（Relay 端是整体替换，客户端每次发送全集）
- `store.collection(name).put(payload, { id })` 写入本地并自动签名
- `store.query({ from, collection, limit, since })` 从多个作者拉取、验签、合并
- `store.queryPage({ from, authors, collection, limit, cursor, includeDeleted, concurrency, maxResponseBytes })` 稳定分页，返回 `{ records, nextCursor, errors, partial }`
  - `errors` 是失败作者列表（`{ peerId, message, code }`），`partial` 表示本页结果不完整；不再静默吞掉失败
  - `concurrency` 限制同时请求的作者数（默认 8）；`maxResponseBytes` 限制本页总响应预算（默认 4MB），超限按 `response-too-large` 降 `limit` 重试
  - `from` 是"向谁要"（peer），`authors` 是"只接受谁签名的记录"（默认等于 `from`）
  - 转发/离线场景：`from: [缓存节点 B], authors: [原作者 A]`
  - 返回记录必须验签通过且 `authorId ∈ authors`；响应只接受本次请求目标 peer，第三方无法抢先应答
- `store.collection(name).delete(id)` 写入带签名的 tombstone
- 每条记录带单调 `version`（put/delete 递增）；同步/缓存合并时版本优先、其次 `updatedAt`，读者缓存过更高版本后拒绝回滚
- `updatedAt` 非法或超前本地时钟 24h 以上的记录会被丢弃，避免排序与分页被污染
- 单条响应超过 512KB（`MAX_STORE_RESPONSE_BYTES`）时返回 `error/response-too-large`，`queryPage` 会自动整页降低 `limit` 重试；不会静默截断分页
- `store.cache.sync()` 拉取并缓存记录/tombstone；返回 `{ fetched, updated, skipped, pages, cursor, errors, partial, removed }`
  - 默认在结束时清理本 collection 超过 30 天或超过 1 万条的缓存；`autoPrune: false` 可关闭
- `cache.prune({ maxAgeMs, maxRecords, collection })` 手动清理读者缓存（含缓存 tombstone）
- `collection.pruneTombstones({ olderThanMs })` 手动清理作者侧旧 tombstone（默认保留 90 天；删太早会让未同步的读者复活旧记录）
- `cache.queryPage()` / `cache.get()` 只读缓存，可离线使用；读取时重新验签
- `cache.clear()` 清理读者副本
- `cache.share({ from, collection, ttl })` 允许其他用户通过本机读取这些作者的缓存
- 转发记录仍保留原作者签名，接收方仍按 `authorId` 验签
- 远端查询仍用 `queryPage()` / `get()`，与缓存互不隐式混用
- `store.get(authorId, collection, id, { includeDeleted })` 读取单条记录
- 记录带 `appId / collection / id / authorId / publicKey / createdAt / updatedAt / version / payload / signature`
- 写记录需要带私钥的身份；SharedWorker 默认的公开身份不能写
- 不做 CAS；同一记录的多端并发编辑仍是后写覆盖（`version` 只用于单调递增和防回滚）

MVP 限制：

- 首次同步/拉取时作者必须在线；缓存后可离线读取，暂不支持固定存储/多副本
- 暂不包含实时订阅、跨作者索引和删除恢复
- 只做存量读取，不负责实时消息
- 单条记录自身超过 512KB 响应预算时无法传输（会得到 `response-too-large`），大文件应拆记录或走 fs/HTTP

## Hub（低层）

`PeerRuntime` / `RelayNode` 内部使用 `PeerHubClient`。只有需要直接操作 MessagePort / 多标签页广播时才使用它。

```js
import { PeerHubClient } from "/nos/peer/hub/client.js";
import { PeerIdentity } from "/nos/peer/index.js";

const identity = await PeerIdentity.ensure("work");
const hub = new PeerHubClient({ name: "my-work-hub" });
await hub.connect({ url: "ws://localhost:8081", identity, account: "work" });
hub.onMessage((payload, { peerId, seq }) => console.log(peerId, seq, payload));
hub.onPeer(({ peerId, state }) => console.log(peerId, state));
await hub.send("bob", new TextEncoder().encode("hello"));
```

同名 `PeerHubClient` 会复用同一个 SharedWorker；一个 Hub 只能绑定一个账号，需要多账号时用 `PeerUser.ensure(account)`（每个账号独立 runtime）。

## 测试

```bash
node --test tests/peer/*.node.test.mjs
# 或 npm run test:peer
```
