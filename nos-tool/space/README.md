# Space

去中心社交应用：个人 Space、关注、微博式 blog。

## 协议

```text
appId: noneos-space

profile    PeerCard JSON
blog       微博记录
follows    PeerCredential 关注凭证
manifest   本地缓存清单
```

## 发布资料

```js
const space = await user.store.open("noneos-space");
await space.serve();

await space.store.collection("profile").put(
  user.card.toJSON(),
  { id: user.id },
);
```

## 发布微博

```js
await space.store.collection("blog").put(
  { text, createdAt: new Date().toISOString() },
  { id: `post-${Date.now()}` },
);
```

## 关注

关注本身是一张自签名的 `PeerCredential`：

```js
const credential = await PeerCredential.issue({
  issuer: user.identity,
  subjectId: targetId,
  data: {
    kind: "follow",
    targetId,
    collections: ["profile", "blog"],
    autoCache: true,
  },
});

await space.store.collection("follows").put(
  credential,
  { id: targetId },
);
```

随后应用会：

```js
await space.store.cache.sync({
  from: [targetId],
  collection: "blog",
});

await space.store.cache.share({
  from: [targetId],
  collection: "blog",
  ttl: 7 * 24 * 3600 * 1000,
});
```

## 路由

每个左侧入口都是独立的子页面，统一挂载到 `layout.html`：

```text
#/nos-tool/space/pages/feed.html
#/nos-tool/space/pages/plaza.html
#/nos-tool/space/pages/following.html
#/nos-tool/space/pages/my-space.html
```

`layout.html` 是父页面，切换子页时侧栏和顶部不销毁。

## 广场

广场通过 `space.find()` 发现当前在线的 Space 提供者，并读取公开的 `profile` / `blog`。可以从广场直接关注对方。

## 数据流

```text
关注者缓存被关注者
→ 被关注者离线
→ 关注者从本地缓存读取
→ 其他节点也可以从关注者读取共享缓存
→ 记录仍然验证原作者签名
```

Relay 只负责转发、服务发现和 RTC 信令，不参与 Space 业务。

## 限制

- 只缓存 `profile` / `blog` 这类公开集合
- 自动缓存有上限，后续需要加入 LRU / 配额
- 关注是关注者单方面声明；要判断“谁关注我”，需要额外索引或通知
- 离线间接发现仍需要缓存清单或查询 Space 提供者
