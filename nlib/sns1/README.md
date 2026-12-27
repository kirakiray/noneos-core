# sns1（试验性）

> **试验性功能**：API、数据结构、默认 `appId` 都可能继续调整，也可能被删除。
> 不要把它当作稳定的 NoneOS Core 内核 API，也不要依赖它作为长期数据协议。

`sns1` 是在现有 Peer / Store 之上组合出来的一层 SNS 领域 API：

目录名带版本号 `sns1`；以后需要不兼容升级时，可以并列提供 `sns2`、`sns3` 等版本，便于迁移和兼容。

- 个人资料：复用现有 `PeerCard` / `PeerProfile`；
- 博客：签名的 Store 记录；
- 关注：我签名的关注关系记录；
- 主动点赞：用户显式调用 `like(post)` 后，保存带原作者签名的完整帖子快照；
- 广场与个人页：通过现有服务发现、Store 查询和签名校验聚合。

它不增加新的传输协议或数据库。资料、博客、关注和点赞都只是普通 Store 记录，因此仍然使用原有的 `serve()`、`service.find()`、`queryPage()`、签名和 tombstone。

## 模块结构

对外入口固定为 `index.js`（`Sns` 门面 + 常量导出），内部按职责拆分：

| 文件 | 职责 |
|---|---|
| `constants.js` | `SNS_APP_ID`、`SNS_SCHEMA_VERSION`、`SNS_COLLECTIONS`、字段长度与分页上限 |
| `normalize.js` | 入参校验、记录 id、分页游标与错误聚合 |
| `context.js` | 共享上下文（`owner` / `appId` / `service` / `store`）与本地分页 |
| `records.js` | `profiles` / `posts` / `follows` / `likes` 记录解码与验签 |
| `profile.js` | 资料发布与读取 |
| `posts.js` | 博客发布、编辑、删除与分页 |
| `follows.js` | 关注、取关、关注列表与关注数统计 |
| `likes.js` | 点赞、取消点赞、是否点赞与点赞列表 |
| `feeds.js` | 个人页、广场与关注动态聚合 |

调用方仍只从 `/nlib/sns1/index.js` 导入，不需要感知内部文件。

## 使用

```js
import { PeerUser } from "/nos/peer/index.js";
import { Sns } from "/nlib/sns1/index.js";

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
  likedBy?,   // 从别人点赞的列表获取时存在（点赞者 userId）
  record,      // 原始签名 Store 记录
}
```

### 关注

```js
await sns.follow(otherUserId);
await sns.unfollow(otherUserId);
await sns.isFollowing(otherUserId);
const ids = await sns.following();

const followingPage = await sns.followingOf(otherUserId, { limit: 20 });
for (const follow of followingPage.records) {
  console.log(follow.userId);
}
```

关注关系用当前用户的身份签名，存进 `follows` 集合。**关注列表属于公开的
Store 数据**：只要自己 `serve()`，其他知道用户 ID 的人就能按普通 Store
查询读取它。`following()` 返回我关注的 userId 数组；`followingOf(userId)`
返回其他用户正在关注的分页列表 `{ records, nextCursor, errors, partial }`，
每条记录含 `userId`、`updatedAt` 和原始签名 `record`。关注数量从
`sns.user(userId).followingCount` 读取；它来自 profile 记录的
`stats.followingCount`，`follow()` / `unfollow()` 成功后会全量重算并重新发布，
不要求调用方遍历关注列表。这个试验版没有私密关注列表。

### 个人页面

```js
const page = await sns.user(otherUserId, { limit: 20 });
// {
//   profile, isFollowing, followingCount,
//   posts: { records, nextCursor },
//   likes: { records, nextCursor },
//   errors, partial,
// }
```

`posts` 是这个用户自己写的博客，`likes` 是 ta 主动点赞过的帖子。
`followingCount` 是 ta 正在关注的人数，来自 profile 的 `stats.followingCount`；
旧 profile 没有该字段时，会回退到分页统计。`record.authorId` 始终是原作者；
`likedBy` 是点赞者的 userId。打开自己的页面时直接读取本地 Store，不会发网络请求。

```js
const liked = await sns.likedBy(userId, { limit: 20, cursor: null });
```

### 广场与关注动态

```js
const square = await sns.square({ limit: 20 });
const feed = await sns.followingFeed({ limit: 20 });
// { posts: SnsPost[], errors, partial }
```

`square()` 会合并本地内容、当前 `service.find()` 能发现的在线用户发布的内容，
以及这些用户主动点赞的帖子。**当前没有全局索引服务**，所以它不保证能看到全网
内容；服务发现也受 Relay 的发现上限约束。`square()` 当前没有跨请求游标，每次
返回本次聚合后最新的 `limit` 条。

### 主动点赞

```js
const result = await sns.like(post);
// { post, liked: true }

console.log(await sns.isLiked(post)); // true
await sns.unlike(post);
console.log(await sns.isLiked(post)); // false
```

点赞是用户主动行为，不再由“阅读”自动触发。只有显式调用 `like(post)` 才会
在 `likes` 集合写入一条由我签名的记录：

1. 先验证原始博客的作者签名；
2. 把**原始 Store 记录**作为快照保存到我的 `likes` 集合；
3. 其他人可以从我的 `likedBy(myId)`、个人页的 `likes` 或广场聚合结果中，
   读到原作者签名的内容。

点赞不要求先关注原作者；重复点赞是幂等的。快照保存后，原作者编辑或删除不会
自动改变旧快照。原作者离线时，只要还有保存了快照的用户在线，内容仍可读取。
取消关注不会删除已点赞的帖子；`unlike()` 只删除自己的点赞记录，已经发给
他人的副本无法撤回。

## 底层数据约定

默认 `appId` 为 `noneos-sns`，结构版本为 `1`：

| collection | 写入者 | payload |
|---|---|---|
| `profiles` | 每个用户自己 | `{ v: 1, card, stats: { followingCount } }` |
| `posts` | 每个用户自己 | `{ v: 1, title, content }` |
| `follows` | 关注者 | `{ v: 1, targetId }` |
| `likes` | 点赞者 | `{ v: 1, snapshot: 原始签名 posts 记录 }` |

这些约定只属于 sns1 的试验性协议。读取时会校验外层签名，以及点赞快照中
嵌套的原始帖子签名；`record.authorId` 等字段不会因为点赞而改变。

## 局限

- 没有评论、粉丝列表、通知、内容审核或举报。
- 没有全局搜索/热搜，也没有跨所有用户的稳定广场分页。
- 所有被 `serve()` 的 Store 记录对可查询者可见，不要用来存放私密内容。
- 已公开的签名快照无法强制从别人手里撤回。
- 这是基于公开 API 的上层模块，不属于 `nos` 核心签名包；未来可能调整或移除。
