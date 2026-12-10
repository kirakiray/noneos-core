# Peer 互联 API（5.0）

5.0 用 `PeerSession + Link` 重写用户互联，旧的 `nos/user`、`nos/publish`、`server/handshake` 已移除。

## 分层

```text
PeerSession（可靠序号/ACK/重传/去重，传输无关）
  └─ SecureLink（握手 + 整帧 AEAD，生产链路）
       ├─ RelayMux（按 from/to 复用一条 WS）
       ├─ RtcProxyLink（SharedWorker 代理给 leader 标签页）
       └─ Rtc DataChannel（leader 标签页直接连接）

FakeLink 只用于测试，位于 tests/peer/helpers/fake-link.js。
```

- SharedWorker 持有 PeerSession + Relay WS；RTC 只能在 Window，所以由 leader 标签页持有。
- 一条 WS 承载所有 peer；服务端按 mux 帧 `from/to` 路由。
- 没有 TURN；RTC 失败自动留在 WS。

## 身份

`PeerIdentity` 是身份领域对象，只负责密钥、`userId` 和签名：

```js
import { PeerIdentity } from "/nos/peer/index.js";

const local = await PeerIdentity.ensure();          // 默认账号 default
const work = await PeerIdentity.ensure("work");     // 同一域名下的另一个账号
const same = await PeerIdentity.fromKeys(local.toJSON());
const publicOnly = PeerIdentity.fromPublic({ userId, publicKey });

// local.id / local.userId = SHA-256(publicKey base64) hex
// local.publicKey / local.privateKey（base64）
const signature = await local.sign("message");
```

身份按账号名保存在 `nos/storage` 的 `nos-peer-identity` 空间：`ensure()` 使用 `default`，`ensure("work")` 使用 `work`。有则复用，没有才创建；旧版本的默认身份会自动迁移，私钥只在本机。

### 三个概念

| 概念 | 作用 | 是否离开本机 |
|---|---|---|
| `account` | 本机账号槽，用来定位保存的私钥；`default` / `work` | 否 |
| `userId` | 由公钥哈希得到的稳定公开身份 | 是 |
| `card` | 随身份保存的公开资料：userId、publicKey、名字、简介、头像、签名 | 是（会话建立后交换） |

`account` 不是用户名，也不能用 `card.name` 代替：卡片名字会变、可能重复，而且收到远端卡片时还没法用它定位本机私钥。

## 身份卡片

```js
await identity.updateCard({
  name: "林墨",
  bio: "正在用 NoneOS Core 做一个去中心化应用。",
});
console.log(identity.card.toJSON());
```

- 默认账号首次创建时卡片名形如 `探索者 88DB`（userId 前 4 位）
- `identity.card`：`PeerCard`，序列化后包含 `userId` / `publicKey` / `name` / `bio` / `avatar` / `updatedAt` / `signature`；`userId` 必须等于 `SHA-256(publicKey)`
- `identity.card.toJSON()`：自包含卡片对象，可直接 `PeerCard.verify(card)` 或 `identity.card.verify()`；验证签名以及 `userId === SHA-256(publicKey)`；`await PeerCard.userId(card)` 用于重新推导 userId
- `PEER_PROFILE_APP_ID` / `PEER_PROFILE_COLLECTION`：标准 Profile Store，用现有 `store.put/get/cache` 持久化并读取 `PeerCard`
- `user.disconnect(relay)` / `user.reconnect(relay)`：单条 Relay 生命周期；意外断线由 Runtime 指数退避自动重连
- `peer.ping()`：PeerSession 端到端 RTT；`peer.rtt` / `peer.transport` 暴露当前链路指标
- Store 请求失败会在另一条 Relay 的 Peer 上重试一次
- `PeerCredential.issue({ issuer, subjectId, data })`：签发自带 `issuerPublicKey` / `signature` 的凭证对象；`PeerCredential.verify(credential)` 只验证公钥归属、签名和篡改，业务字段由应用解释
- `identity.updateCard(patch)`：更新、签名并持久化
- 卡片是公开资料，不包含私钥；PeerSession 建立后（通常首次发送消息时）自动交换；Hub 会拒绝 `userId` 与连接身份不一致或签名无效的卡片

## PeerUser（推荐入口）

`PeerUser` 是本地用户聚合根：identity + store/cache + 多条 Relay + 服务。

```js
import { PeerUser } from "/nos/peer/index.js";

const user = await PeerUser.ensure();
await user.connect("ws://localhost:8081");
await user.connect("ws://localhost:8082");

const blog = await user.store.open("noneos-blog");
await blog.serve();

const peers = await user.services.find("noneos-blog");
```

- `user.store.open(appId)` 每个 appId 只创建一个 `PeerService`
- `serve()` 向所有在线 Relay 声明；`find()` 合并去重
- 某条连接失效时，`user.peer(id)` 会尝试其他连接
- Relay 定期做轻量 RTT 探测，`user.relayStats` / `user.probeNow()` 可查看或触发；`peer()` 按 EWMA 延迟和失败率选择连接
- 多个 `appId` 的 `user.store.open(appId)` 只创建应用服务，不各建连接；底层复用同一个 `PeerNode` / `PeerSession`，消息按 appId 分流
- `user.close()` 关闭所有连接

## PeerNode（单连接底层）

`PeerNode` 表示一条 Relay 连接：持有身份、远端 `Peer` 和服务发现；多 Relay 场景优先用 `PeerUser`。

```js
import { PeerNode } from "/nos/peer/index.js";

const node = await PeerNode.connect({
  relay: "ws://localhost:8081",
  // account 省略时为 "default"
  account: "default",
});

console.log(node.id); // 本地 userId

node.on("message", (message) => {
  console.log(message.from, message.text);
});

const bob = node.peer(remoteUserId); // 同一 userId 返回同一 Peer

bob.on("message", (message) => console.log(message.text));
bob.on("state", ({ state, previous }) => console.log(previous, "->", state));
bob.on("card", (card) => console.log("card:", card.name)); // 自动交换的公开卡片

console.log(bob.card);

await bob.sendText("hello");
await bob.sendJson({ type: "ping" });

// 服务发现：返回 Peer[]，已排除自己
await node.services.serve("chat-v1");
const peers = await node.services.find("chat-v1");
```

- `PeerNode.connect()` 完成 ECDSA 挑战应答并建立 SharedWorker；省略 `identity` 时由 SharedWorker 按 `account` 加载/生成身份，页面只拿到公钥（`node.identity.hasPrivateKey === false`）。
- `account` 省略时为 `"default"`；同一页面多个账号时 `PeerNode` 会自动使用不同的 SharedWorker 名称。
- 传入 `identity` 时 `account` 自动取 `identity.account`，不需要重复传；只有省略 `identity` 时才用 `account` 选择要加载的账号。
- `Peer.state`：`idle` → `connecting` → `open` → `closed`。
- `PeerNode` 事件：`peer` / `message` / `card` / `state` / `error` / `close`；`Peer` 事件：`message` / `card` / `state` / `error`。
- `node.card` / `node.updateCard(patch)` 管理本机卡片；`peer.card` 是远端卡片，连接建立后自动同步。
- `name` 是 SharedWorker 通道名，不是卡片昵称；默认按 `account` 生成，普通多账号场景不需要传，只有需要自定义多标签页共享边界时才手动指定。
- `node.close()` 会关闭所有 Peer 和底层 Hub。

## Store（存量数据 MVP）

```js
const blog = await node.services.open("noneos-blog");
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

- `services.open(appId)` 不自动声明；多次 `serve()` 累积声明（Relay 端整体替换）
- `put` 写入本地 `nos/storage` 并签名，记录带单调 `version`
- `query` 拉取、验签、合并；首次拉取需要作者在线，`store.cache` 后可离线读取
- `queryPage` 支持 `cursor` / `nextCursor`、多作者归并、稳定排序
- `queryPage` 返回 `{ records, nextCursor, errors, partial }`；`errors` 是失败作者列表，`partial` 表示结果不完整
- `queryPage({ concurrency, maxResponseBytes })` 限制并发作者数与总响应预算（默认 8 / 4MB）
- `queryPage({ from, authors })`：`from` 是"向谁要"，`authors` 是"只接受谁的签名"（默认 = `from`）。转发场景用 `from: [缓存节点], authors: [原作者]`
- 返回记录必须验签通过且 `authorId ∈ authors`；响应只接受请求目标 peer，第三方无法抢先应答
- `version` 优先、`updatedAt` 其次做合并与防回滚；`updatedAt` 非法或超前 24h 的记录会被丢弃
- 单条响应超过 512KB 返回 `response-too-large`，`queryPage` 自动降低 `limit` 重试
- `delete` 写入 tombstone；默认查询过滤，`includeDeleted: true` 用于同步
- `store.cache.sync` / `cache.queryPage` 提供显式读者缓存和离线读取；`sync` 返回 `errors/partial/removed`，默认清理本 collection 超过 30 天/1 万条的缓存（`autoPrune: false` 关闭）
- `cache.prune({ maxAgeMs, maxRecords })` 清理读者缓存；`collection.pruneTombstones({ olderThanMs })` 清理作者侧旧 tombstone（默认 90 天）
- `cache.share({ from, collection, ttl })` 允许 B 转发 A 的缓存记录；C 仍验证 A 的签名
- 写入需要带私钥的身份
- 暂不包含实时订阅和删除恢复

## Hub 客户端（低层）

`PeerNode` 内部使用 `PeerHubClient`；只有需要直接操作 MessagePort / 多标签页广播时才使用。

```js
import { PeerHubClient } from "/nos/peer/hub/client.js";

const hub = new PeerHubClient(); // 默认 /nos/peer/hub/shared-worker.js
await hub.connect({ url: "ws://localhost:8081" });
console.log(hub.userId);

hub.onMessage((payload, { peerId, seq }) => {
  console.log(peerId, seq, new TextDecoder().decode(payload));
});
hub.onPeer(({ peerId, state }) => console.log(peerId, state));

await hub.send(remoteUserId, new TextEncoder().encode("hello"));

// 服务发现
await hub.registerServices(["chat-v1"]);
const users = await hub.lookupService("chat-v1");
```

- `connect` 会自动加载/生成身份、完成 ECDSA 挑战应答，再建立 SharedWorker。
- 每个页面创建一个客户端；所有标签页共享同一条 WS 和身份。
- 传入 `identity` 可覆盖默认身份。

## 低层 PeerSession

```js
import { PeerSession } from "/nos/peer/session.js";
import { RelayMux } from "/nos/peer/relay/mux.js";
import { WebSocketTransport } from "/nos/peer/relay/websocket-transport.js";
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

`send` 默认可靠；ACK 超时重传 `maxRetries` 次。`ReorderBuffer` 负责乱序/去重。

## 服务端

```bash
npm run relay -- --port 8081
# 持久化离线信箱
npm run relay -- --port 8081 --mailbox ./mailbox.json
npm run test:relay
```

- 连接后先做 ECDSA 挑战应答；服务端校验 `userId == sha256(publicKey)`。
- 公钥查询 / 服务发现使用文本控制帧。
- 离线信箱默认内存，`--mailbox` 使用 JSON 文件持久化。

## 链路加密（SecureLink）

Hub 同时配置了身份和 `resolvePublicKey` 时，会为每个远端 peer 包一层 `SecureLink`：

- 握手：双方各生成一次性 ECDH P-256 临时密钥 + 16B nonce，hello 用身份私钥签名
- 密钥：`HKDF(ECDH(临时密钥), salt=双方 nonce, info=双方临时公钥)`
- 数据：整个 `PeerSession` 帧（含 seq/ack 头）做 AES-GCM
- 公钥：`lookup` 结果校验 `userId == sha256(publicKey)`，SharedWorker 再做 TOFU pin（`nos-peer-pins`）
- 中继只能看到 mux `from/to` 与密文；改头、伪造 ACK、跨会话重放都会失败

**剩余边界**：服务发现由中继应答，恶意中继可以替换返回的 userId；拿到 userId 后的链路是自证的，但“这个 userId 是不是你要找的人”需要应用层/带外确认。中继仍可拒绝服务、延迟、选择性转发，也能看到通信元数据；单中继无法根治审查。链路是会话绑定的——中继信箱里上一会话的密文帧在新会话无法解密，离线实时消息暂不保证，离线数据请用 Store + cache。

## 限制

- 真实 RTC/SharedWorker 需要浏览器环境；Node 测试使用 `tests/peer/helpers/fake-link.js` 与 fake RTCPeerConnection。
- 没有 TURN；RTC 失败回退 WS。
- 中继可见通信元数据，也可拒绝服务；匿名/抗审查不在当前模型内。
- 没有应用层 profile（用户名/头像）；组件层只显示 userId。

## Store 测试注入与限制

`ServiceStore` / `PeerService` 接受可选的 `storage`，`StoreCollection` / `StoreCache` 通过 service 上的 `storage` 读取：

```js
const store = new ServiceStore(node, appId, { storage: memoryStorage });
```

生产默认仍使用 `nos/storage`（`nos-peer-store`）。Store 查询会跳过签名损坏的记录；`queryPage()` 还会校验 `authorId ∈ authors`，`get()` 校验返回记录确实属于请求的 appId / collection / id / authorId。缓存共享会按 TTL 过滤后再分页。

实现要点（改 Store 前先看）：

- `store-record.js` 是签名载荷、`version`、时间比较的唯一来源；`put` / `delete` / `verifyRecord` / 排序必须共用，否则会出现签名覆盖字段不一致。
- 本地记录与缓存都写"顺序索引"（`order:` / `del:` / `corder:` / `cdel:`），查询只按索引取一页再读记录，避免全表 `getItem`；索引缺失时按旧记录自动重建（`order-ready` / `corder-ready` 标记）。
- 响应大小由应答方按 `MAX_STORE_RESPONSE_BYTES`（512KB）检查，超限返回 `error/response-too-large`；客户端整页降低 `limit` 重试，保证全局游标不错位。
- 回滚过滤不会让分页提前结束：`nextCursor` 按本页考察到的最后一条候选推进。

- RTC 默认使用 Google / Cloudflare STUN；如需跨对称 NAT 直连，通过 `hubOptions.rtcConfig` 配置自有 TURN。

- `services.find(appId, { limit = 10 })` 默认最多返回 10 个服务提供者；Relay 的 service-lookup 也接收 limit 并默认截断为 10，客户端切片只是兜底。
