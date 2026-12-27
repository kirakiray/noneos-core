/**
 * API 文档的 const 变量对象结构检查器。
 * st-markdown 的代码块在 shadow DOM 中，渲染后把 `const x` 的 x 与已知类型的回调参数包装成按钮；
 * 点击后打开 st-dialog 结构树，子对象用原生 <details> 逐级展开。
 */

// 变量按钮在 st-markdown 的 shadow DOM 内，页面级 api.css 不会命中它。
const VAR_STYLE = `
.api-var {
  display: inline;
  appearance: none;
  -webkit-appearance: none;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  letter-spacing: inherit;
  line-height: inherit;
  text-align: left;
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-decoration-color: color-mix(in srgb, var(--md-sys-color-primary) 70%, transparent);
  text-underline-offset: .16em;
  cursor: pointer;
}
.api-var:hover {
  color: var(--md-sys-color-primary);
  text-decoration-color: currentColor;
}
.api-var:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}
.api-var[aria-expanded="true"] {
  color: var(--md-sys-color-primary);
  text-decoration-color: currentColor;
}
`;

const value = (type, preview = "", note = "") => ({ kind: "value", type, preview, note });
const string = (preview = "", note = "") => value("string", preview, note);
const number = (preview = "", note = "") => value("number", preview, note);
const boolean = (preview = "", note = "") => value("boolean", preview, note);
const fn = (signature, note = "") => ({ kind: "function", signature, note });
const ref = (name, note = "") => ({ kind: "ref", name, note });
const array = (type, item, note = "") => ({ kind: "array", type, item, note });
const object = (type, fields, note = "") => ({ kind: "object", type, fields, note });

const SHAPES = {
  PeerCard: object("PeerCard", {
    userId: string("32-byte hex", "资料卡所属用户的 userId"),
    publicKey: string("ECDSA P-256 · base64", "用户公钥，用于验证资料签名"),
    name: string("", "公开显示名"),
    bio: string("", "个人简介"),
    avatar: string("", "头像内容或地址"),
    updatedAt: string("ISO 时间", "资料最近更新时间"),
    signature: string("ECDSA P-256", "用户对这份资料的签名"),
  }, "可公开验证的签名资料卡"),
  PeerIdentity: object("PeerIdentity", {
    id: string("userId", "userId 的别名"),
    userId: string("", "由公钥派生的用户 ID"),
    account: string("", "本机账号名"),
    publicKey: string("base64", "ECDSA P-256 公钥"),
    hasPrivateKey: boolean("true", "本地是否保存签名私钥"),
    sign: fn("sign(data) → Promise<string>", "用私钥签署数据并返回签名"),
    verifySignature: fn("verifySignature(data, signature) → Promise<boolean>", "用公钥校验数据与签名"),
  }, "密钥、账号与签名身份"),
  PeerProfile: object("PeerProfile", {
    account: string("", "对应本机账号"),
    identity: ref("PeerIdentity", "该账号的签名身份"),
    card: ref("PeerCard", "当前公开资料卡"),
    update: fn("update(patch) → Promise<PeerCard>", "合并更新资料并返回新的 PeerCard"),
    ensureValid: fn("ensureValid() → Promise<PeerCard>", "确保资料卡有效，必要时重新签发"),
    save: fn("save() → Promise<void>", "把当前资料卡保存到本地"),
  }, "本机用户的公开资料存储"),
  PeerClient: object("PeerClient", {
    userId: string("", "当前登录用户的 userId"),
    account: string("", "当前登录账号名"),
    state: string('"idle" | "connecting" | "open" | "reconnecting" | "closed"', "与 Relay / PeerCore 的连接状态"),
    connected: boolean("", "当前是否已连接"),
    isLeader: boolean("", "此页面是否是该账号的 leader 连接"),
    connect: fn("connect(options) → Promise<PeerClient>", "连接 Relay 并初始化 PeerCore"),
    close: fn("close() → void", "断开连接并释放资源"),
  }, "页面与账号级 PeerCore 之间的客户端"),
  Services: object("Services", {
    serve: fn("serve(appId | appIds) → Promise<PeerUser>", "对外声明某个 appId 的服务"),
    find: fn("find(appId, { limit? }) → Promise<Peer[]>", "发现提供某个 appId 的在线 Peer"),
    lookup: fn("lookup(appId, { limit? }) → Promise<string[]>", "按 appId 查找在线用户 userId"),
    open: fn("open(appId, options?) → PeerService", "打开某个 appId 的 PeerService"),
  }, "服务声明与发现"),
  PeerService: object("PeerService", {
    appId: string('"noneos-sns"', "服务所属 appId"),
    store: ref("ServiceStore", "用于查询 Store 的服务句柄"),
    serve: fn("serve() → Promise<void>", "对外声明该服务"),
    find: fn("find(options?) → Promise<PeerUser[]>", "查找提供同一服务的其他用户"),
    close: fn("close() → void", "关闭该服务并释放资源"),
  }, "一个 SNS 服务句柄"),
  ServiceStore: object("ServiceStore", {
    appId: string('"noneos-sns"', "Store 所属的 appId"),
    collection: fn("collection(name) → StoreCollection", "取得某个集合的读写入口"),
    query: fn("query({ from, authors, collection }) → Promise<Page>", "按条件查询签名 Store 记录"),
    queryPage: fn("queryPage({ from, authors, collection, limit?, cursor? }) → Promise<Page>", "按游标分页查询记录"),
    get: fn("get(authorId, collection, id) → Promise<Record | null>", "按作者、集合和 ID 读取单条记录"),
  }, "Store 查询与记录读取层"),
  SnsPost: object("SnsPost", {
    id: string("", "帖子 ID"),
    authorId: string("", "作者 userId"),
    title: string("", "帖子标题"),
    content: string("", "帖子正文"),
    createdAt: string("ISO 时间", "创建时间"),
    updatedAt: string("ISO 时间", "最近编辑时间"),
    version: number("1", "编辑版本号"),
    "likedBy?": string("点赞者 userId", "读取点赞快照时的点赞者"),
    record: ref("SignedRecord", "对应的原始签名 Store 记录"),
  }, "Sns 博客文章视图"),
  SignedRecord: object("SignedRecord", {
    appId: string('"noneos-sns"', "记录所属的 appId"),
    collection: string('"posts" | "profiles" | "follows" | "likes"', "记录所在集合"),
    id: string("", "记录 ID"),
    authorId: string("", "签名作者的 userId"),
    createdAt: string("ISO 时间", "记录创建时间"),
    updatedAt: string("ISO 时间", "记录最近更新时间"),
    version: number("1", "记录版本号"),
    payload: object("payload", {
      v: number("1", "payload 的 schema 版本"),
      title: string("", "帖子标题"),
      content: string("", "帖子正文"),
    }, "业务载荷；不同集合的字段不同"),
    signature: string("ECDSA P-256", "作者对整条记录的签名"),
  }, "普通签名 Store 记录"),
  PostPage: object("PostPage", {
    records: array("SnsPost[]", ref("SnsPost", "分页结果中的一篇帖子"), "本页的 SnsPost 列表"),
    nextCursor: value("Cursor | null", "分页游标", "下一页游标；null 表示没有更多"),
  }, "分页结果"),
  FeedPage: object("FeedPage", {
    posts: array("SnsPost[]", ref("SnsPost", "聚合结果中的一篇帖子"), "聚合后的 SnsPost 列表"),
    errors: array("StoreError[]", ref("StoreError", "读取失败的来源错误"), "加载失败来源的错误"),
    partial: boolean("", "是否有来源失败，结果可能不完整"),
  }, "广场或关注动态聚合结果"),
  UserPage: object("UserPage", {
    profile: ref("PeerCard", "该用户的公开资料卡"),
    isFollowing: boolean("", "我当前是否已关注该用户"),
    followingCount: number("", "该用户正在关注多少人（profile 的 stats 缓存）"),
    posts: ref("PostPage", "该用户发布的博客"),
    likes: ref("PostPage", "该用户主动点赞的帖子"),
    errors: array("StoreError[]", ref("StoreError", "读取失败的来源错误"), "读取失败来源的错误"),
    partial: boolean("", "是否有来源失败，结果可能不完整"),
  }, "sns.user(userId) 的返回值"),
  FollowPage: object("FollowPage", {
    records: array("FollowRecord[]", ref("FollowRecord", "关注列表中的一条记录"), "正在关注用户的记录列表"),
    nextCursor: value("Cursor | null", "分页游标", "下一页游标；null 表示没有更多"),
    errors: array("StoreError[]", ref("StoreError", "读取失败的来源错误"), "读取失败来源的错误"),
    partial: boolean("", "是否有来源失败，结果可能不完整"),
  }, "sns.followingOf(userId) 的返回值"),
  FollowRecord: object("FollowRecord", {
    userId: string("被关注者的 userId", "该用户正在关注的对象"),
    updatedAt: string("ISO 时间", "关注关系的更新时间"),
    record: ref("SignedRecord", "原始签名关注记录"),
  }, "关注列表中的一条记录"),
  StoreError: object("StoreError", {
    peerId: string("失败的来源 peer，可缺省", "读取失败的数据来源"),
    code: string("错误码，可缺省", "错误分类码"),
    message: string("", "错误说明"),
  }, "部分来源加载失败时的错误"),
  LikeResult: object("LikeResult", {
    post: ref("SnsPost", "被点赞的帖子快照"),
    liked: boolean("true", "本次是否处于已点赞状态"),
  }, "sns.like(post) 的返回值"),
  StringArray: array("string[]", string("userId", "一个被关注者的 userId"), "userId 列表"),
  Boolean: value("boolean", "true | false", "布尔基础值"),
  Sns: object("Sns", {
    owner: ref("PeerUser", "这个 Sns 实例所属的本地用户"),
    appId: string('"noneos-sns"', "SNS 命名空间，默认 noneos-sns"),
    service: ref("PeerService", "SNS 的 Store 服务句柄"),
    profile: ref("PeerCard", "当前用户自己的公开资料卡"),
    methods: object("methods", {
      serve: fn("serve() → Promise<Sns>", "发布资料并声明 SNS 服务"),
      profileOf: fn("profileOf(userId) → Promise<PeerCard | null>", "读取某用户已发布的资料卡"),
      publishProfile: fn("publishProfile() → Promise<PeerCard>", "把当前资料卡发布到 profiles 集合"),
      publishPost: fn("publishPost({ title, content }) → Promise<SnsPost>", "发布一篇带签名的博客"),
      editPost: fn("editPost(postId, patch) → Promise<SnsPost>", "编辑自己的博客"),
      deletePost: fn("deletePost(postId) → Promise<boolean>", "删除自己的博客，返回是否成功"),
      myPosts: fn("myPosts({ limit?, cursor? }) → Promise<PostPage>", "分页读取自己发布的博客"),
      follow: fn("follow(userId) → Promise<FollowRecord>", "关注用户并写入签名 follows 记录"),
      unfollow: fn("unfollow(userId) → Promise<boolean>", "取消关注，返回是否删除记录"),
      isFollowing: fn("isFollowing(userId) → Promise<boolean>", "检查我是否关注了该用户"),
      following: fn("following() → Promise<string[]>", "返回我关注的 userId 列表"),
      followingOf: fn("followingOf(userId, options?) → Promise<FollowPage>", "分页读取任意用户正在关注的人"),
      user: fn("user(userId, options?) → Promise<UserPage>", "读取某用户的资料、关注数、博客和点赞"),
      likedBy: fn("likedBy(userId, options?) → Promise<PostPage>", "读取某用户主动点赞的帖子"),
      square: fn("square(options?) → Promise<FeedPage>", "读取广场帖子聚合结果"),
      followingFeed: fn("followingFeed(options?) → Promise<FeedPage>", "读取我关注的人的帖子聚合结果"),
      like: fn("like(post) → Promise<LikeResult>", "给帖子点赞并保存签名快照"),
      isLiked: fn("isLiked(post) → Promise<boolean>", "检查我是否已点赞该帖子"),
      unlike: fn("unlike(post) → Promise<boolean>", "取消点赞，返回是否删除记录"),
      close: fn("close() → void", "关闭 SNS 实例并释放服务"),
    }, "Sns 的公开方法（全部 async，close 除外）"),
  }, "Sns：SNS 领域层实例"),
  PeerUser: object("PeerUser", {
    id: string("userId", "userId 的别名"),
    account: string('"my-account"', "本机账号名"),
    state: string('"idle" | "connecting" | "open" | "reconnecting" | "closed"', "PeerUser 的连接状态"),
    identity: ref("PeerIdentity", "当前账号的签名身份"),
    card: ref("PeerCard", "当前用户的公开资料卡"),
    profile: ref("PeerProfile", "本机资料管理对象"),
    client: ref("PeerClient", "底层 PeerClient 连接客户端"),
    services: ref("Services", "服务声明与发现入口"),
    methods: object("methods", {
      connect: fn("connect(options?) → Promise<PeerUser>", "连接 Relay 并准备 PeerCore"),
      updateCard: fn("updateCard(patch) → Promise<PeerCard>", "更新本地用户资料卡"),
      peer: fn("peer(peerId) → Peer", "获取某个 peerId 的 Peer 句柄"),
      send: fn("send(peerId, data, options?) → Promise<MessageReceipt>", "通过 Relay 向指定 peer 发送数据"),
      ping: fn("ping(peerId, options?) → Promise<number>", "探测指定 peer 的往返延迟"),
      relayStats: fn("relayStats() → Promise<RelayStat[]>", "读取当前 Relay 连接统计"),
      probeNow: fn("probeNow() → Promise<RelayStat[]>", "立即探测 Relay 并返回最新统计"),
      disconnect: fn("disconnect(relay) → Promise<void>", "断开指定 Relay"),
      reconnect: fn("reconnect(relay) → Promise<boolean>", "重新连接指定 Relay，返回是否成功"),
      close: fn("close(reason?) → void", "关闭用户连接并释放资源"),
    }, "PeerUser 的公开方法"),
  }, "本地用户聚合根：身份、资料、Store 与多条 Relay 连接"),
  Peer: object("Peer", {
    id: string("userId", "远端用户的 userId"),
    userId: string("", "id 的别名"),
    state: string('"idle" | "connecting" | "open" | "closed"', "与对端的会话状态"),
    card: ref("PeerCard", "最近一次收到的对方资料卡；会话建立前可能为 null"),
    rtt: value("number | null", "毫秒", "最近一次 ping 的往返延迟"),
    transport: string('"relay" | "rtc"', "当前主链路"),
    methods: object("methods", {
      on: fn("on(event, handler) → unsubscribe", "订阅 message / card / state / error"),
      send: fn("send(data, options?) → Promise<MessageReceipt>", "向对端发送二进制数据"),
      sendText: fn("sendText(text) → Promise<MessageReceipt>", "发送 UTF-8 文本"),
      sendJson: fn("sendJson(value) → Promise<MessageReceipt>", "发送 JSON 数据"),
      ping: fn("ping(options?) → Promise<number>", "测量往返延迟并更新 rtt"),
    }, "Peer 的公开方法"),
  }, "远端用户句柄"),
  PeerMessage: object("PeerMessage", {
    from: string("userId", "发送方 userId"),
    to: string("userId", "接收方 userId"),
    seq: value("number | null", "", "会话内可靠消息序号；可为 null"),
    via: string('"relay" | "rtc"', "这条消息实际经过的通道"),
    receivedAt: number("毫秒时间戳", "收到消息的本地时间"),
    data: value("Uint8Array", "原始字节副本", "消息内容（每次读取返回拷贝）"),
    byteLength: number("", "消息字节数"),
    text: string("UTF-8 解码后", "按 UTF-8 解码的消息文本"),
    json: fn("json() → any", "把 data 当作 JSON 解析"),
  }, "收到的一条消息"),
  PeerCredential: object("PeerCredential", {
    type: string('"PeerCredential"', "凭证类型标记"),
    version: number("1", "凭证格式版本"),
    issuerId: string("userId", "签发者的 userId"),
    issuerPublicKey: string("SPKI base64", "签发者公钥，验证时直接使用"),
    subjectId: string("userId", "凭证描述的主体用户 ID"),
    data: object("data", {
      appId: string('"noneos-blog"', "示例：应用 appId"),
      scopes: array("string[]", string("scope", "权限字符串"), "示例：权限列表"),
      level: number("3", "示例：等级"),
    }, "应用自定义数据；此结构是示例，应用可自由定义"),
    issuedAt: number("1797221504555", "签发时间（毫秒时间戳）"),
    signature: string("base64", "对规范化 payload 的 ECDSA 签名"),
  }, "可独立验证的自定义凭证"),
  PeerSession: object("PeerSession", {
    state: string('"new" | "open" | "closed"', "会话状态"),
    receivedThrough: number("", "已按序交付到的 seq"),
    rtt: value("number | null", "毫秒", "最近一次 ping 的往返延迟"),
    pendingCount: number("", "等待 ACK 的消息数量"),
    link: value("Link", "底层通信链路", "当前主链路，Relay 或 RTC"),
    methods: object("methods", {
      start: fn("start() → PeerSession", "绑定链路并启动会话"),
      send: fn("send(data, options?) → Promise<SendResult>", "可靠发送，收到 ACK 后 resolve"),
      onMessage: fn("onMessage(handler) → unsubscribe", "注册消息回调，返回取消函数"),
      onClose: fn("onClose(handler) → unsubscribe", "注册关闭回调，返回取消函数"),
      ping: fn("ping({ timeout? }) → Promise<number>", "发送 PING 并返回 RTT"),
      resync: fn("resync() → void", "重置两侧序号空间，用于密钥轮换"),
      replaceLink: fn("replaceLink(link) → void", "替换主链路并按原 seq 重发未确认消息"),
      close: fn("close(reason?) → void", "关闭会话并清理定时器"),
    }, "PeerSession 的公开方法"),
  }, "一对用户的可靠会话；通常由 PeerCore 内部持有"),
  StoreCollection: object("StoreCollection", {
    name: string('"posts"', "集合名称"),
    put: fn("put(payload, { id? }) → Promise<StoreRecord>", "写入或更新一条签名记录"),
    getLocal: fn("getLocal(id) → Promise<StoreRecord | null>", "读取当前用户的本地记录"),
    listLocal: fn("listLocal(options?) → Promise<StoreRecord[]>", "分页读取本地记录"),
    delete: fn("delete(id) → Promise<StoreRecord>", "写入 tombstone 删除记录"),
    pruneTombstones: fn("pruneTombstones(options?) → Promise<PruneResult>", "清理过期的删除记录"),
  }, "某个 collection 的本地读写入口"),
  StorePage: object("StorePage", {
    records: array("StoreRecord[]", ref("StoreRecord", "这一页的记录"), "本页的签名记录"),
    nextCursor: value("Cursor | null", "分页游标", "下一页游标；null 表示没有更多"),
    errors: array("StoreError[]", ref("StoreError", "读取失败的来源错误"), "加载失败来源的错误"),
    partial: boolean("", "是否有来源失败，结果可能不完整"),
  }, "ServiceStore.queryPage() 的分页结果"),
  StoreRecord: object("StoreRecord", {
    appId: string("", "所属 appId"),
    collection: string("", "所属集合"),
    id: string("", "记录 ID"),
    authorId: string("userId", "签名作者"),
    publicKey: string("base64", "作者公钥"),
    createdAt: string("ISO 时间", "记录创建时间"),
    updatedAt: string("ISO 时间", "最近更新时间"),
    version: number("1", "记录版本号"),
    payload: value("object", "任意 JSON 数据", "业务载荷，由写入方定义"),
    signature: string("ECDSA P-256", "作者对记录的签名"),
  }, "ServiceStore / StoreCollection 的签名记录"),
  RelayStat: object("RelayStat", {
    url: string("ws://…", "这条 Relay 的地址"),
    state: string('"open"', "当前 Relay 状态"),
    rtt: number("毫秒", "探测延迟"),
    samples: number("", "有效探测样本数"),
    failures: number("", "探测失败次数"),
    attempts: number("", "探测总次数"),
    failureRate: number("0..1", "失败率"),
  }, "一条 Relay 连接的统计"),
  MessageReceipt: object("MessageReceipt", {
    to: string("userId", "接收方 userId"),
    seq: value("number | null", "", "会话内可靠消息序号"),
    acked: boolean("", "对方是否已 ACK"),
    attempts: number("1", "发送尝试次数"),
  }, "Peer.send 系列方法的返回回执"),
  PeerArray: array("Peer[]", ref("Peer", "一个远端用户句柄"), "Peer 列表"),
  RelayStatArray: array("RelayStat[]", ref("RelayStat", "一条 Relay 连接的统计"), "当前打开的 Relay 列表"),
  StringValue: string("", "字符串基础值"),
  NumberValue: number("", "数字基础值"),
};

const SIMPLE_SHAPES = {
  user: "PeerUser",
  sns: "Sns",
  blog: "PeerService",
  chat: "PeerService",
  myCard: "PeerCard",
  card: "PeerCard",
  identity: "PeerIdentity",
  def: "PeerIdentity",
  work: "PeerIdentity",
  bob: "Peer",
  peer: "Peer",
  peers: "PeerArray",
  stats: "RelayStatArray",
  session: "PeerSession",
  credential: "PeerCredential",
  posts: "StoreCollection",
  one: "StoreRecord",
  record: "StoreRecord",
  message: "PeerMessage",
  signature: "StringValue",
  rtt: "NumberValue",
  valid: "Boolean",
  node: "Boolean",
  post: "SnsPost",
  edited: "SnsPost",
  ok: "Boolean",
  item: "SnsPost",
  next: "PostPage",
  ids: "StringArray",
  followingPage: "FollowPage",
  follow: "FollowRecord",
  square: "FeedPage",
  feed: "FeedPage",
  liked: "PostPage",
  result: "LikeResult",
  likedPage: "PostPage",
};

const escapeHTML = (value) => String(value ?? "")
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;");

function resolveShape(spec) {
  if (spec?.kind !== "ref") return spec;
  return SHAPES[spec.name] || value(spec.name);
}

function typeLabel(shape) {
  if (shape.kind === "ref") return shape.name;
  if (shape.kind === "array") return shape.type || `${typeLabel(resolveShape(shape.item))}[]`;
  if (shape.kind === "function") return "function";
  return shape.type || shape.kind;
}

function nodeHTML(spec, key = "", stack = new Set()) {
  let shape = resolveShape(spec);
  const note = spec?.note || (spec?.kind === "ref" ? shape.note : "") || "";
  const noteHTML = note ? `<span class="obj-note">— ${escapeHTML(note)}</span>` : "";
  if (spec?.kind === "ref") {
    if (stack.has(spec.name)) {
      return `<div class="obj-leaf"><span class="obj-spacer"></span>${key ? `<span class="obj-key">${escapeHTML(key)}:</span>` : ""}<span class="obj-type">${escapeHTML(spec.name)}</span><span class="obj-preview">↺ 递归引用</span></div>`;
    }
    stack = new Set(stack);
    stack.add(spec.name);
  }
  const keyHTML = key ? `<span class="obj-key">${escapeHTML(key)}</span><span class="obj-punct">:</span>` : "";
  if (shape.kind === "object") {
    return `<details class="obj-node"><summary>${keyHTML}<span class="obj-type">${escapeHTML(shape.type)}</span><span class="obj-brace">{…}</span>${noteHTML}</summary><div class="obj-branch">${fieldsHTML(shape.fields, stack)}</div></details>`;
  }
  if (shape.kind === "array") {
    return `<details class="obj-node"><summary>${keyHTML}<span class="obj-type">${escapeHTML(typeLabel(shape))}</span><span class="obj-brace">[…]</span>${noteHTML}</summary><div class="obj-branch"><div class="obj-array-item"><span class="obj-index">0</span>${nodeHTML(shape.item, "", stack)}</div></div></details>`;
  }
  if (shape.kind === "function") {
    return `<div class="obj-leaf"><span class="obj-spacer"></span>${keyHTML}<span class="obj-fn">ƒ ${escapeHTML(shape.signature)}</span>${noteHTML}</div>`;
  }
  return `<div class="obj-leaf"><span class="obj-spacer"></span>${keyHTML}<span class="obj-value-type">${escapeHTML(shape.type)}</span>${shape.preview ? `<span class="obj-preview">${escapeHTML(shape.preview)}</span>` : ""}${noteHTML}</div>`;
}

function fieldsHTML(fields, stack) {
  return Object.entries(fields).map(([key, value]) => nodeHTML(value, key, stack)).join("");
}

function rootHTML(shape) {
  if (shape.kind === "object") return `<div class="obj-tree">${fieldsHTML(shape.fields, new Set([shape.type]))}</div>`;
  return `<div class="obj-tree">${nodeHTML(shape, "", new Set())}</div>`;
}

function shapeForVariable(name, line) {
  if (name === "page") {
    if (/\bsns\.user\s*\(/.test(line)) return "UserPage";
    if (/\bsns\.myPosts\s*\(/.test(line)) return "PostPage";
    if (/\bqueryPage\s*\(/.test(line)) return "StorePage";
    return null;
  }
  if (name === "profile") {
    return /\bopenApp\s*\(/.test(line) ? "PeerService" : "PeerProfile";
  }
  if (name === "item") {
    return /\bstats\b/.test(line) ? "RelayStat" : "SnsPost";
  }
  return SIMPLE_SHAPES[name] || null;
}

function locateText(nodes, offset) {
  let low = 0;
  let high = nodes.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const item = nodes[mid];
    if (offset < item.start) high = mid - 1;
    else if (offset >= item.end) low = mid + 1;
    else return item;
  }
  return null;
}

function decorateCodeBlock(code) {
  if (code.querySelector(".api-var")) return;
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let text = "";
  let node;
  while ((node = walker.nextNode())) {
    const start = text.length;
    text += node.data;
    nodes.push({ node, start, end: text.length });
  }
  if (!text.includes("const ") && !text.includes("=>")) return;

  const declarations = [];
  const addDeclaration = (name, start, anchorIndex) => {
    const keyword = locateText(nodes, anchorIndex);
    if (!keyword || keyword.node.parentElement?.closest(".tk-comment, .tk-string")) return;
    const lineStart = text.lastIndexOf("\n", anchorIndex) + 1;
    const lineEnd = text.indexOf("\n", anchorIndex);
    const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
    const shapeName = shapeForVariable(name, line);
    if (!shapeName) return;
    const end = start + name.length;
    const target = locateText(nodes, start);
    if (!target || end > target.end) return;
    if (declarations.some((item) =>
      item.target.node === target.node && item.start === start - target.start)) return;
    declarations.push({ target, start: start - target.start, end: end - target.start, name, shapeName });
  };

  const re = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)/g;
  let match;
  while ((match = re.exec(text))) {
    const start = match.index + match[0].length - match[1].length;
    addDeclaration(match[1], start, match.index);
  }

  const arrowParam = /\(\s*([A-Za-z_$][\w$]*)\s*\)\s*=>/g;
  while ((match = arrowParam.exec(text))) {
    const start = match.index + match[0].indexOf(match[1]);
    addDeclaration(match[1], start, match.index);
  }

  const grouped = new Map();
  for (const item of declarations) {
    if (!grouped.has(item.target)) grouped.set(item.target, []);
    grouped.get(item.target).push(item);
  }
  for (const [target, items] of grouped) {
    items.sort((a, b) => b.start - a.start);
    for (const item of items) {
      if (target.node.data.slice(item.start, item.end) !== item.name) continue;
      const middle = target.node.splitText(item.start);
      middle.splitText(item.end - item.start);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "api-var";
      button.textContent = item.name;
      button.dataset.objectName = item.name;
      button.dataset.objectShape = item.shapeName;
      button.setAttribute("aria-label", `查看 ${item.name} 的对象结构`);
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-expanded", "false");
      middle.replaceWith(button);
      attachVariableButton(button);
    }
  }
}

let anchor = null;
let inspectorDialog = null;
let nameEl = null;
let typeEl = null;
let noteEl = null;
let bodyEl = null;

function clearAnchor() {
  if (anchor) anchor.setAttribute("aria-expanded", "false");
  anchor = null;
}

function closeInspector() {
  if (!inspectorDialog) return;
  if (inspectorDialog.hasAttribute("open")) inspectorDialog.removeAttribute("open");
  clearAnchor();
}

function openInspector(button) {
  if (!inspectorDialog) return;
  const shape = SHAPES[button.dataset.objectShape];
  if (!shape) return;
  if (anchor) anchor.setAttribute("aria-expanded", "false");
  anchor = button;
  button.setAttribute("aria-expanded", "true");
  nameEl.textContent = button.dataset.objectName;
  typeEl.textContent = typeLabel(shape);
  noteEl.textContent = shape.note || "";
  noteEl.hidden = !shape.note;
  bodyEl.innerHTML = rootHTML(shape);
  bodyEl.scrollTop = 0;
  const scrollBody = inspectorDialog.shadowRoot?.querySelector(".body");
  if (scrollBody) scrollBody.scrollTop = 0;
  inspectorDialog.setAttribute("open", "");
}

function attachVariableButton(button) {
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openInspector(button);
  });
}

function initInspector() {
  inspectorDialog = document.querySelector("#api-object-dialog");
  if (!inspectorDialog) return;
  nameEl = inspectorDialog.querySelector("[data-object-name]");
  typeEl = inspectorDialog.querySelector("[data-object-type]");
  noteEl = inspectorDialog.querySelector("[data-object-note]");
  bodyEl = inspectorDialog.querySelector("[data-object-body]");
  inspectorDialog.querySelector("[data-object-close]").addEventListener("click", closeInspector);
  inspectorDialog.addEventListener("close", clearAnchor);
}

function decorateAll() {
  for (const markdown of document.querySelectorAll("st-markdown")) {
    const root = markdown.shadowRoot;
    if (!root) continue;
    if (!root.querySelector("style[data-object-inspector]")) {
      const style = document.createElement("style");
      style.dataset.objectInspector = "";
      style.textContent = VAR_STYLE;
      root.appendChild(style);
    }
    for (const block of root.querySelectorAll(".code-block")) {
      if (block.querySelector(".code-lang")?.textContent.trim().toUpperCase() !== "JS") continue;
      const code = block.querySelector("code");
      if (code) decorateCodeBlock(code);
    }
  }
}

async function boot() {
  if (!customElements.get("st-markdown") || !customElements.get("st-dialog")) {
    await Promise.all([
      customElements.whenDefined("st-markdown"),
      customElements.whenDefined("st-dialog"),
    ]);
  }
  initInspector();
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      decorateAll();
    });
  };
  for (const markdown of document.querySelectorAll("st-markdown")) {
    const content = markdown.shadowRoot?.querySelector(".content");
    if (content) new MutationObserver(schedule).observe(content, { childList: true, subtree: true });
  }
  decorateAll();
  schedule();
  setTimeout(schedule, 120);
}

void boot();
