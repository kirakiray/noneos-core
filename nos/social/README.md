# nos/social

通用社交模块，封装在 PeerUser / Store / PeerCredential 之上。

默认协议：

```text
appId: noneos-space
profile   PeerCard
blog      微博/短内容
follows   自签名关注凭证
manifest  缓存清单
```

Relay 不参与业务；模块不自动创建连接。

## 快速使用

```js
import { Social } from "/nos/social/index.js";

const social = await Social.open();

await social.connect(["ws://localhost:8081"]);
await social.serve();

const state = await social.refresh();
```

## 发布资料

```js
await social.updateProfile({
  name: "林墨",
  bio: "正在用 Social 模块",
});
```

会同时：

- 更新本地 `PeerIdentity.card`
- 重新签名
- 写入 `noneos-space / profile`

不需要应用再手动发布一次。

## 发布内容

```js
await social.publish("第一条微博");
```

或：

```js
await social.publish({
  text: "第一条微博",
  topic: "space",
});
```

## 关注

```js
await social.follow(targetId);
```

内部会：

1. 签发自签名 `PeerCredential`
2. 写入 `follows`
3. `cache.sync` 关注者的公开 profile / blog
4. `cache.share` 成为缓存节点
5. 更新 manifest

取消关注：

```js
await social.unfollow(targetId);
```

## 读取

```js
await social.refresh();

social.state.posts;
social.state.plaza;
social.state.follows;
social.state.profiles;
```

读取任意用户卡片：

```js
const card = await social.readProfile(authorId);
```

## API

| 方法 | 作用 |
|---|---|
| `Social.open({ user?, appId?, account? })` | 打开本地社交空间 |
| `social.connect(relay or relays)` | 连接 Relay |
| `social.serve()` | 声明 noneos-space 服务 |
| `social.refresh()` | 同步关注、缓存、广场 |
| `social.updateProfile(patch)` | 更新卡片并发布 |
| `social.publish(content, { id? })` | 发布 blog |
| `social.follow(userId, options?)` | 关注并缓存 |
| `social.unfollow(userId)` | 取消关注 |
| `social.readProfile(userId)` | 读取并验证卡片 |
| `social.feed()` / `plaza()` | 获取动态 / 广场 |
| `social.close()` | 关闭当前 Store 服务 |

## 设计边界

- `follow` 仍然是应用协议，不进入 Peer 核心
- 缓存只在关注时同步一次，后续可再调用 `refresh()`
- 未实现关注者反查、LRU 配额和撤销传播
- 其他应用可以复用模块，但应使用相同的 `noneos-space` 协议
