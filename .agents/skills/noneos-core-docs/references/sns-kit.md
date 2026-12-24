# sns-kit（试验性）

`/nos-lib/sns-kit/index.js` 是建立在 Peer / Store 之上的一层试验性 SNS 领域 API。接口、数据结构和默认 `appId` 都可能调整或移除，不是稳定的 NoneOS Core 内核 API。

## 入口

```js
import { Sns } from "/nos-lib/sns-kit/index.js";

const sns = Sns.open(user); // 默认 appId: noneos-sns
await sns.serve();          // 发布当前资料 + 声明 SNS 服务
```

导出的常量：`SNS_APP_ID`、`SNS_SCHEMA_VERSION`、`SNS_COLLECTIONS`（`profiles` / `posts` / `follows` / `shares`）。`Sns.open(user, { appId })` 可使用隔离的命名空间。

## API 速查

- `sns.profile`：当前 `PeerCard`。
- `user.updateCard(patch)` + `sns.publishProfile()`：前者修改并签名账号级
  `PeerUser.card`，后者把最新卡片发布到 SNS `profiles` 集合；没有 SNS 专属资料。
- `sns.profileOf(userId)`：读取签名资料，离线时返回 `null`。
- `sns.publishPost({ title, content })`、`sns.editPost(id, patch)`、`sns.deletePost(id)`、`sns.myPosts({ limit, cursor })`。
- `sns.follow(userId)`、`sns.unfollow(userId)`、`sns.isFollowing(userId)`、`sns.following()`。
- `sns.user(userId, { limit, cursor, timeout })`：返回 `{ profile, isFollowing, posts, shared, errors, partial }`。
- `sns.sharedBy(userId, { limit, cursor, timeout })`：读取某人公开保存的分享。
- `sns.square({ limit, timeout, discoverLimit })`、`sns.followingFeed({ limit, timeout })`。
- `sns.viewPost(post)`：记录阅读；只有原作者在当前关注列表内时，才把原始签名帖子快照保存为我的公开分享。返回 `{ post, shared }`。
- `sns.unshare(post)`、`sns.close()`。

## 数据约定

默认 `noneos-sns`，当前 schema `v = 1`，全部是普通签名 Store 记录：

| collection | writer | payload |
|---|---|---|
| `profiles` | 用户自己 | `{ v: 1, card: PeerCard.toJSON() }` |
| `posts` | 用户自己 | `{ v: 1, title, content }` |
| `follows` | 关注者 | `{ v: 1, targetId }` |
| `shares` | 保存并公开分享的人 | `{ v: 1, snapshot: 原始签名 posts 记录 }` |

`SnsPost` 视图包含 `id/authorId/title/content/createdAt/updatedAt/version/record`，从分享取得时另有 `sharedBy`。读取时验证外层记录签名和分享内嵌的原始帖子签名；`authorId` 始终是原作者。

## 语义与边界

- `viewPost` 是明确的“看过”动作；列表曝光不算，未关注原作者或自己的博客不会产生分享记录。
- 快照是查看时的历史版本；原作者之后编辑/删除不会自动修改旧快照。作者离线时，只要保存者在线上，其他用户仍可通过保存者的 `shares` 获取。
- 取消关注只停止以后新增分享，已有分享保留到显式 `unshare(post)`；已发出的副本不能强制撤回。
- `square` 只合并本地内容与当前 `services.find()` 可发现的在线 SNS 服务提供者，没有全局索引，当前也不返回跨请求游标。
- `follows` 和其他 Store 记录一样可被查询；不要在其中放私密数据。
- 当前限制：标题最长 120 字符、正文最长 50,000 字符；没有评论、点赞、粉丝列表、通知与审核。

交互示例：`/nos-tool/sns/`。它是使用 sns-kit 的试验性页面，不属于 `nos` 核心。
