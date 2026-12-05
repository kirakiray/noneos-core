# Social

基于 `nos/social` 的轻量去中心社交应用。

## 页面

- `home.html`：我的资料、发布 blog、我的历史（可删除）
- `plaza.html`：在线用户、推送该用户的 Relay
- `user.html?id=userId`：查看用户卡片和发布内容

## 数据

```text
noneos-space / profile
noneos-space / blog
```

应用只负责展示，资料更新、发布、广场和用户内容读取都调用 `nos/social`。
