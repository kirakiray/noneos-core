# sns-kit（试验性）

> **试验性功能**：API、数据结构、默认 `appId` 都可能继续调整，也可能被删除。
> 不要把它当作稳定的 NoneOS Core 内核 API，也不要依赖它作为长期数据协议。

`sns-kit` 是在现有 Peer / Store 之上组合出来的一层 SNS 领域 API：

- 个人资料：复用现有 `PeerCard` / `PeerProfile`；
- 博客：签名的 Store 记录；
- 关注：我签名的关注关系记录；
- 广场与个人页：通过现有服务发现、Store 查询和签名校验聚合；
- “看过”的内容：如果原作者在我的关注列表中，就保存带原作者签名的完整快照。

它不增加新的传输协议或数据库。资料、博客、关注和分享都只是普通 Store 记录，因此仍然使用原有的 `serve()`、`service.find()`、`queryPage()`、签名和 tombstone。

## 使用

```js
import { PeerUser } from "/nos/peer/index.js";
import { Sns } from "/nos-lib/sns-kit/index.js";

const user = await PeerUser.ensure("my-account");
await user.connect("ws://localhost:8081");

const sns = Sns.open(user);
await sns.serve(); // 发布当前资料，并声明 noneos-sns 服务
```

`Sns.open(user, { appId })` 可以指定另一套 SNS 命名空间；默认使用导出的
`SNS_APP_ID`（`noneos-sns`）。

### 个人资料

```js
sns.profile; // 当前 PeerCard
const myCard = await user.updateCard({ name: "林墨", bio: "在写博客" });
await sns.publishProfile(); // 发布最新 PeerCard 到 SNS profiles
const otherCard = await sns.profileOf(otherUserId); // 离线或不存在时为 null
```

资料属于账号级的 `PeerUser.card`（`sns.profile` 和 `user.card` 是同一份
PeerCard），不是 SNS 专属资料。先用 `user.updateCard(patch)` 修改、重新签名
并保存用户卡片，再调用 `sns.publishProfile()` 把最新卡片发布到 `profiles`
集合，其他用户才能读到更新。`serve()` 也会发布当前资料。

### 博客

```js
const post = await sns.publishPost({
  title: "第一篇",
  content: "博客正文……",
});

await sns.editPost(post.id, { title: "新标题" });
await sns.deletePost(post.id);

const mine = await sns.myPosts({ limit: 20, cursor: null });
```

标题最长 120 字符，正文最长 50,000 字符。发布和修改都会重新签名为新的
Store `version`；删除写入标准 tombstone。`post` 是 `SnsPost` 视图：

```js
{
  id, authorId, title, content,
  createdAt, updatedAt, version,
  sharedBy?,   // 从别人的分享获取时存在
  record,      // 原始签名 Store 记录
}
```

### 关注

```js
await sns.follow(otherUserId);
await sns.unfollow(otherUserId);
await sns.isFollowing(otherUserId);
const ids = await sns.following();
```

关注关系用当前用户的身份签名，存进 `follows` 集合。**关注列表属于公开的
Store 数据**：只要自己 `serve()`，其他知道用户 ID 的人就能按普通 Store
查询读取它。这个试验版没有私密关注列表。

### 个人页面

```js
const page = await sns.user(otherUserId, { limit: 20 });
// {
//   profile, isFollowing,
//   posts: { records, nextCursor },
//   shared: { records, nextCursor },
//   errors, partial,
// }
```

`posts` 是这个用户自己写的博客，`shared` 是 ta 看过并保存下来的别人的内容。
`record.authorId` 始终是原作者；`sharedBy` 是保存并公开分享的人。打开自己的
页面时直接读取本地 Store，不会发网络请求。

```js
const shared = await sns.sharedBy(userId, { limit: 20, cursor: null });
```

### 广场与关注动态

```js
const square = await sns.square({ limit: 20 });
const feed = await sns.followingFeed({ limit: 20 });
// { posts: SnsPost[], errors, partial }
```

`square()` 会合并本地内容、当前 `service.find()` 能发现的在线用户发布的内容，
以及这些用户公开保存的分享。**当前没有全局索引服务**，所以它不保证能看到全网
内容；服务发现也受 Relay 的发现上限约束。`square()` 当前没有跨请求游标，每次
返回本次聚合后最新的 `limit` 条。

### 看过与分享

```js
const result = await sns.viewPost(post);
// { post, shared: true | false }

await sns.unshare(post);
```

只有显式调用 `viewPost(post)` 才算“看过”；列表中出现或 SSR 返回帖子都不会
自动触发。规则是：

1. 先验证原始博客的作者签名；
2. 原作者在当前用户的关注列表中时，把**原始 Store 记录**作为快照，写进一条
   由我签名的 `shares` 记录；否则不保存；
3. 其他人可以从我的 `sharedBy(myId)`、我的个人页 `shared` 或广场聚合结果中，
   读到原作者签名的内容。

分享是**历史快照**：原作者编辑或删除后，旧快照不会自动改变或消失。原作者
离线时，只要还有保存了快照的用户在线，内容仍可读取。取消关注只会停止以后
新增分享，已经保存的分享会保留，直到显式 `unshare()`；已经发给他人的副本
无法撤回。

## 底层数据约定

默认 `appId` 为 `noneos-sns`，结构版本为 `1`：

| collection | 写入者 | payload |
|---|---|---|
| `profiles` | 每个用户自己 | `{ v: 1, card }` |
| `posts` | 每个用户自己 | `{ v: 1, title, content }` |
| `follows` | 关注者 | `{ v: 1, targetId }` |
| `shares` | 保存者 | `{ v: 1, snapshot: 原始签名 posts 记录 }` |

这些约定只属于 sns-kit 的试验性协议。读取时会校验外层签名，以及分享中
嵌套的原始帖子签名；`record.authorId` 等字段不会因为分享而改变。

## 局限

- 没有评论、点赞、粉丝列表、通知、内容审核或举报。
- 没有全局搜索/热搜，也没有跨所有用户的稳定广场分页。
- 所有被 `serve()` 的 Store 记录对可查询者可见，不要用来存放私密内容。
- 已公开的签名快照无法强制从别人手里撤回。
- 这是基于公开 API 的上层模块，不属于 `nos` 核心签名包；未来可能调整或移除。
