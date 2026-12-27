# sns1（试验性）

`/nlib/sns1/index.js` 是建立在 Peer / Store 之上的一层试验性 SNS 领域 API。接口、数据结构和默认 `appId` 都可能调整或移除，不是稳定的 NoneOS Core 内核 API。

## 入口

```js
import { Sns } from "/nlib/sns1/index.js";

const sns = Sns.open(user); // 默认 appId: noneos-sns
await sns.serve();          // 发布当前资料 + 声明 SNS 服务
```

导出的常量：`SNS_APP_ID`、`SNS_SCHEMA_VERSION`、`SNS_COLLECTIONS`（`profiles` / `posts` / `follows` / `likes`）。`Sns.open(user, { appId })` 可使用隔离的命名空间。

内部按职责拆分为 `constants.js` / `normalize.js` / `context.js` / `records.js` / `profile.js` / `posts.js` / `follows.js` / `likes.js` / `feeds.js`，`index.js` 仅保留 `Sns` 门面与公开导出；调用方仍从 `/nlib/sns1/index.js` 导入。

## API 速查

- `sns.profile`：当前 `PeerCard`。
- `user.updateCard(patch)` + `sns.publishProfile()`：前者修改并签名账号级
  `PeerUser.card`，后者把最新卡片发布到 SNS `profiles` 集合；没有 SNS 专属资料。
- `sns.profileOf(userId)`：读取签名资料，离线时返回 `null`。
- `sns.publishPost({ title, content })`、`sns.editPost(id, patch)`、`sns.deletePost(id)`、`sns.myPosts({ limit, cursor })`。
- `sns.follow(userId)`、`sns.unfollow(userId)`、`sns.isFollowing(userId)`、`sns.following()`；`sns.followingOf(userId, { limit, cursor, timeout })` 返回该用户正在关注的分页列表。
- `sns.user(userId, { limit, cursor, timeout })`：返回 `{ profile, isFollowing, followingCount, posts, likes, errors, partial }`；`followingCount` 读取 profile 的 `stats.followingCount`，旧资料缺失时会回退统计。
- `sns.likedBy(userId, { limit, cursor, timeout })`：读取某人主动点赞的帖子。
- `sns.square({ limit, timeout, discoverLimit })`、`sns.followingFeed({ limit, timeout })`。
- `sns.like(post)`：主动点赞并保存原作者签名的帖子快照，返回 `{ post, liked: true }`；无需关注原作者。
- `sns.isLiked(post)`、`sns.unlike(post)`、`sns.close()`。

## 数据约定

默认 `noneos-sns`，当前 schema `v = 1`，全部是普通签名 Store 记录：

| collection | writer | payload |
|---|---|---|
| `profiles` | 用户自己 | `{ v: 1, card: PeerCard.toJSON(), stats: { followingCount } }` |
| `posts` | 用户自己 | `{ v: 1, title, content }` |
| `follows` | 关注者 | `{ v: 1, targetId }` |
| `likes` | 点赞者 | `{ v: 1, snapshot: 原始签名 posts 记录 }` |

`SnsPost` 视图包含 `id/authorId/title/content/createdAt/updatedAt/version/record`，从点赞列表取得时另有 `likedBy`。读取时验证外层记录签名和点赞快照内嵌的原始帖子签名；`authorId` 始终是原作者。

## 语义与边界

- `like` 是明确的用户主动动作；不依赖关注关系，重复调用是幂等的。
- `follow()` / `unfollow()` 成功后会从自己的 `follows` 记录全量重算 `followingCount` 并重新发布 profile；关注数不要用 `following().length`（只读一页）计算。
- 点赞快照是点赞时的历史版本；原作者之后编辑/删除不会自动修改旧快照。作者离线时，只要点赞者在线上，其他用户仍可通过点赞者的 `likes` 获取。
- 取消关注不会删除已有点赞；`unlike(post)` 只删除自己的点赞记录，已发出的副本不能强制撤回。
- `square` 只合并本地内容与当前 `services.find()` 可发现的在线 SNS 服务提供者，没有全局索引，当前也不返回跨请求游标。
- `follows` 和其他 Store 记录一样可被查询；不要在其中放私密数据。
- 当前限制：标题最长 120 字符、正文最长 50,000 字符；没有评论、粉丝列表、通知与审核。

交互示例：`/nos-tool/sns/`。它是使用 sns1 的试验性页面，不属于 `nos` 核心。
