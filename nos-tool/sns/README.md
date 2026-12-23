# SNS 试验场

一个仿 X / Twitter 三栏布局的交互式 SNS 示例，使用 [`nos-lib/sns-kit`](../../nos-lib/sns-kit/README.md)。
`sns-kit` 目前是试验性功能，接口和数据格式可能继续调整。
页面使用 Senti-UI 组件与 Material 3 色彩角色变量（`--md-sys-color-*`），
自定义的侧栏、卡片、按钮和渐变全部消费同一套颜色体系，自动适配浅色与深色主题。

支持：

- 首次进入时填写本地账号并连接 Relay；
- 编辑并发布个人资料；
- 发布、修改、删除自己的博客；
- 浏览广场、进入用户主页、关注/取消关注；
- 打开一篇帖子会调用 `sns.viewPost()`；如果已关注原作者，会把该帖子的签名快照保存为公开分享；
- 在“我的资料”中查看并取消自己的公开分享。

入口：

```text
/nos-tool/sns/
```

## 本地体验

1. 先运行 `npm run static` 和 `npm run relay`；
2. 打开 `/nos-tool/sns/?account=sns-a`，使用账号 `sns-a` 连接；
3. 在“我的资料”里修改资料，在“我的博客”里发一篇博客；
4. 新开一个标签页访问 `/nos-tool/sns/?account=sns-b`，连接后从广场进入 `sns-a` 的主页并关注；
5. 点开 `sns-a` 的博客“阅读全文”，再新开第三个标签页访问 `/nos-tool/sns/?account=sns-c`；
6. 关闭 `sns-a` 的标签页，刷新 `sns-c` 的广场，就能从 `sns-b` 的公开分享里看到 `sns-a` 的博客。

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
个人页的 `ptab=posts|shared` 会保留标签页，`from=…` 用于返回原来的列表。

## 说明

- 广场只聚合当前 `services.find()` 能发现的在线 SNS 用户，没有全局索引；
- 分享是点时间点的签名快照；原作者离线后，内容仍可从保存者那里读取，但原作者编辑/删除不会回溯修改旧快照；
- 关注列表和分享都是公开的 Store 记录，不要放私密内容；
- 这里只是试验应用，不是 `nos` 核心的一部分。
