# SNS 试验场

一个仿 X / Twitter 三栏布局的交互式 SNS 示例，使用 [`nos-lib/sns1`](../../nos-lib/sns1/README.md)。
`sns1` 目前是试验性功能，接口和数据格式可能继续调整。
页面使用 Senti-UI 组件与 Material 3 色彩角色变量（`--md-sys-color-*`），
自定义的侧栏、卡片、按钮和渐变全部消费同一套颜色体系，自动适配浅色与深色主题。

需要同时测试 4 个账号时，使用 [SNS 多窗口测试台](../sns-multi/README.md)：
`npm run static` 会同时启动 3011–3014 四个独立 origin，并在一个屏幕内并排显示 4 个 iframe。

支持：

- 首次进入时填写本地账号并连接 Relay；
- 编辑并发布个人资料；
- 发布、修改、删除自己的博客；
- 浏览广场、进入用户主页、关注/取消关注；
- 用户主页展示 ta 的关注数量与正在关注的人，点击某人即可继续进入对方主页；
- 点击帖子上的“点赞”主动调用 `sns.like()`，保存带原作者签名的点赞快照；再次点击可取消；
- 在个人主页的“点赞”标签查看自己或别人点赞过的帖子，不依赖是否关注原作者。

入口：

```text
/nos-tool/sns/
```

## 本地体验

1. 先运行 `npm run static` 和 `npm run relay`；
2. 打开 `/nos-tool/sns/?account=sns-a`，使用账号 `sns-a` 连接；
3. 在“我的资料”里修改资料，在“我的博客”里发一篇博客；
4. 新开一个标签页访问 `/nos-tool/sns/?account=sns-b`，连接后在广场或用户主页给 `sns-a` 的博客点赞；
5. 再新开第三个标签页访问 `/nos-tool/sns/?account=sns-c`，刷新广场；
6. 关闭 `sns-a` 的标签页后，`sns-c` 仍能从 `sns-b` 的点赞列表里读到 `sns-a` 的博客快照。

页面使用 `o-router` 嵌套路由：`pages/main.html` 是共享布局和状态父页，
`pages/square.html`、`following.html`、`mine.html`、`me.html`、`profile.html`
是只声明 `parent = "./main.html"` 的子路由。切换子页时父页不会销毁，
SNS 连接和已加载数据保持不动。

路由地址在 hash 里，账号、Relay 和具体子页面参数也写在子页面路径的 query 中：

```
/nos-tool/sns/#/nos-tool/sns/pages/following.html?account=sns-me&relay=ws%3A%2F%2Flocalhost%3A8081
/nos-tool/sns/#/nos-tool/sns/pages/profile.html?account=sns-me&relay=ws%3A%2F%2Flocalhost%3A8081&user=…&ptab=posts&from=square
```

刚打开时也兼容旧的 `?account=…&relay=…` 外层参数，以及旧的
`main.html?view=…` hash 路由，会自动迁移到嵌套子路由。

每个页面固定使用开始时指定的本地账号，不提供页面内账号切换。需要体验多个用户时，请打开多个标签页并使用不同的 `account` 参数。

刷新页面或使用浏览器前进后退时，`o-router` 会按当前子页面路由恢复视图；
个人页的 `ptab=posts|likes` 会保留标签页，`from=…` 用于返回原来的列表。

## 说明

- 广场只聚合当前 `services.find()` 能发现的在线 SNS 用户，没有全局索引；
- 点赞是点时间点的签名快照；原作者离线后，内容仍可从点赞者那里读取，但原作者编辑/删除不会回溯修改旧快照；
- 关注列表和点赞都是公开的 Store 记录，不要放私密内容；
- 这里只是试验应用，不是 `nos` 核心的一部分。
