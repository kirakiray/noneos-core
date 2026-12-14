---
name: noneos-core-docs
description: NoneOS Core 核心文档：虚拟文件系统、nos/storage、Peer 用户互联、Service Worker 与安装信任。
version: "5.0.0"
---

# NoneOS Core 核心文档

NoneOS Core 是基于浏览器的虚拟操作系统内核，提供**虚拟文件系统**和 **Peer 用户互联**两大能力。

## 安装

```html
<script src="https://cdn.jsdelivr.net/gh/ofajs/ofa.js@5/dist/ofa.min.js"></script>
<l-m src="https://core.noneos.com/nos-lib/nos-version/nos-version.html"></l-m>
<nos-version auto-install></nos-version>
<script type="module">
  $("nos-version").on("installed", () => console.log("NoneOS Core 已就绪"));
</script>
```

参考：[nos-version](references/nos-version.md) | [根证书与密钥轮换](references/root-cert.md)

---

## 核心功能 1：挂载文件系统

```js
import { init, get } from "/nos/fs/main.js";

await init("my-app");
const file = await get("my-app/index.html", { create: "file" });
await file.write("<h1>Hello NoneOS</h1>");
```

挂载后通过 `/$my-app/index.html` 访问；CDN 资源可用 `/gh/...` 简写。

```js
import { open, mount } from "/nos/fs/main.js";
const handle = await open();
await mount(handle);
```

详细：[文件系统 API](references/fs-api.md)

---

## 核心功能 2：Peer 用户互联（5.0 重写）

5.1 使用 `PeerUser + PeerClient + PeerCore`（账号级 SharedWorker）：每 peer 一个会话，多 Relay 只是候选链路（failover 无重复投递），SecureLink 整帧加密并支持密钥轮换。

### 身份

```js
import { PeerIdentity } from "/nos/peer/index.js";
const identity = await PeerIdentity.ensure("default"); // 账号显式传入
const work = await PeerIdentity.ensure("work");    // 同一域名下的另一个账号
console.log(identity.id); // sha256(publicKey)
```

`PeerIdentity` 负责密钥与签名。`ensure(account)` 按账号名加载，没有才创建；省略账号名使用 `default`。同一域名可保存多个账号。`PeerNode.connect()` 省略 `identity` 时由 SharedWorker 按 `account` 加载/生成并持久化到 `nos/storage`，页面侧只拿到公钥。身份自带公开卡片：`identity.updateCard({ name, bio })`，卡片带 `userId` / `publicKey` / `signature`，可用 `PeerCard.verify()` 验证签名和 userId/publicKey 的哈希关系；PeerSession 建立后自动交换，Hub 会拒绝无效卡片，`peer.card` 读取对方卡片。

### 推荐入口：PeerUser

```js
import { PeerUser } from "/nos/peer/index.js";

const user = await PeerUser.ensure("my-app"); // account 必填
await user.connect("ws://localhost:8081");

user.on("message", (message) => {
  console.log(message.from, message.text);
});

const bob = user.peer(remoteUserId);
bob.on("message", (message) => console.log(message.text));
await user.send(remoteUserId, "hello");
```

- `PeerUser` = identity + store/cache + 多条 Relay + 共享服务
- `user.openApp(appId)` 打开应用数据空间（兼容别名 `user.store.open`）
- `user.services.find()` 跨 Relay 合并去重
- `PeerIdentity` 只负责密钥/账号/卡片
- 5.0 的 `PeerRuntime` / `RelayNode` / `PeerDirectory` / `PeerHubClient` 已删除，能力并入 `PeerUser` 与账号级 `PeerCore`。

### 服务发现

```js
await user.services.serve("chat-v1");
const peers = await user.services.find("chat-v1"); // Peer[]
```

### Store（存量数据 MVP）

```js
const blog = await user.store.open("blog-v1");
await blog.serve(); // 作者

await blog.store.collection("posts").put(
  { title: "Hello", body: "..." },
  { id: "hello" },
);

const authors = await blog.find();
const feed = await blog.store.query({
  from: authors,
  collection: "posts",
  limit: 20,
});
```

记录写入本地并签名；读者按需拉取、验签。支持 `queryPage` cursor 分页、`delete` tombstone、`store.cache` 离线读取和 `cache.share` 缓存转发；同步按 `updatedAt` 合并，不做 version/CAS；写入需要带私钥的身份。

### 低层 API

`PeerSession` 独立于传输，提供序号、累计 ACK、重传、乱序缓冲和去重；`RelayMux` 在一条 WS 上按 `from/to` 复用多个 peer。连接、选路、failover 由账号级 `PeerCore`（SharedWorker）承担；无 SharedWorker 环境自动页面内降级。

```js
import { PeerSession } from "/nos/peer/protocol/session.js";
const session = new PeerSession({ link }).start();
await session.send(bytes);
session.replaceLink(nextLink);
```

完整说明：[Peer 互联 API](references/peer.md)

### 服务端

```bash
npm run relay -- --port 8081
npm run relay -- --port 8081 --mailbox ./mailbox.json
npm run test:relay
```

Rust 服务端 `server/relay/`：WS 中继、挑战应答认证、公钥查询、服务发现、离线信箱。

---

## 核心功能 3：本地数据存储

```js
import { storage, getStorage } from "/nos/storage/main.js";

await storage.setItem("settings", { theme: "dark" });
const settings = await storage.getItem("settings");

const appStore = getStorage("my-app");
await appStore.setItem("token", "abc");
```

支持复杂类型、nos/fs 文件句柄、跨标签页同步。详细：[storage](references/storage.md)

> 5.0 不再提供 `LocalUser.getStorage()` / `RemoteUser.getStorage()` 的用户隔离与远端共享；需要时在应用层自行按 `userId` 建独立 `getStorage(id)` 空间。

---

## 其他参考

- [Peer 互联 API](references/peer.md)
- [storage](references/storage.md)
- [nos-version](references/nos-version.md)
- [根证书与密钥轮换](references/root-cert.md)
- [n-icon](references/n-icon.md)
- [nos-lib](references/nos-lib.md)
- [locale-text](references/locale-text.md)
- [代码风格规范](references/fs-api.md#代码风格规范)
