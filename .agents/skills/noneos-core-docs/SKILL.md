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

5.0 使用 `PeerSession + Link`：FakeLink → WS Relay → RTC DataChannel，SharedWorker 负责多标签页共享。

### 身份

```js
import { PeerIdentity } from "/nos/peer/index.js";
const identity = await PeerIdentity.ensure();       // 默认账号 default
const work = await PeerIdentity.ensure("work");    // 同一域名下的另一个账号
console.log(identity.id); // sha256(publicKey)
```

`PeerIdentity` 负责密钥与签名。`ensure(account)` 按账号名加载，没有才创建；省略账号名使用 `default`。同一域名可保存多个账号。`PeerNode.connect()` 省略 `identity` 时由 SharedWorker 按 `account` 加载/生成并持久化到 `nos/storage`，页面侧只拿到公钥。身份自带公开卡片：`identity.updateCard({ name, bio })`，卡片带 `userId` / `publicKey` / `signature`，可用 `PeerCard.verify()` 验证签名和 userId/publicKey 的哈希关系；PeerSession 建立后自动交换，Hub 会拒绝无效卡片，`peer.card` 读取对方卡片。

### 推荐入口：PeerRuntime

```js
import { PeerRuntime } from "/nos/peer/index.js";

const runtime = await PeerRuntime.create(identity);
await runtime.connect("ws://localhost:8081");

const node = runtime.nodes[0];

node.on("message", (message) => {
  console.log(message.from, message.text);
});

const bob = node.peer(remoteUserId);
bob.on("message", (message) => console.log(message.text));
await bob.sendText("hello");
```

- `PeerNode` = 本地身份 + 一条 Relay 连接 + 所有远端 `Peer` + 服务发现
- 自动完成 ECDSA 挑战应答；省略 `identity` 时由 SharedWorker 加载/生成身份，页面只拿到公钥
- 所有标签页共享一条 Relay WS 和同一身份
- 自动尝试 RTC 直连，失败回退 WS
- 可选 E2EE（身份 + 公钥解析）
- 不传 `identity` 时用 `account` 选择账号（默认 `"default"`）；传了 `identity` 时账号自动取 `identity.account`，不用重复传；`name` 只是 SharedWorker 通道名，不是卡片昵称，默认自动生成

- `PeerRuntime` = 一个身份 + 多条 Relay 连接 + 共享服务/事件
- 服务用 `runtime.services.open(appId)`，`serve()` 会声明到所有连接
- `PeerNode` 只代表单条连接，多 Relay 场景不要直接用它做业务入口

底层 `PeerHubClient` 仍保留，用于直接操作 MessagePort / 多标签页广播。

### 服务发现

```js
await runtime.services.serve("chat-v1");
const peers = await runtime.services.find("chat-v1"); // Peer[]
```

### Store（存量数据 MVP）

```js
const blog = await runtime.services.open("blog-v1");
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

记录写入本地并签名；读者按需拉取、验签。支持 `queryPage` cursor 分页、`delete` tombstone 和 `store.cache` 离线读取；同步按 `updatedAt` 合并，不做 version/CAS；写入需要带私钥的身份。

### 低层 API

`PeerSession` 独立于传输，提供序号、累计 ACK、重传、乱序缓冲和去重；`RelayMux` 在一条 WS 上按 `from/to` 复用多个 peer。

```js
import { PeerSession } from "/nos/peer/session.js";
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
