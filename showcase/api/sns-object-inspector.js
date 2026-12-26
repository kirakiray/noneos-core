/**
 * SNS API 文档的 const 变量对象结构检查器。
 * st-markdown 的代码块在 shadow DOM 中，渲染后把 `const x` 的 x 包装成按钮；
 * 点击后打开 st-dialog 结构树，子对象用原生 <details> 逐级展开。
 */

const value = (type, preview = "") => ({ kind: "value", type, preview });
const string = (preview = "") => value("string", preview);
const number = (preview = "") => value("number", preview);
const boolean = (preview = "") => value("boolean", preview);
const fn = (signature) => ({ kind: "function", signature });
const ref = (name) => ({ kind: "ref", name });
const array = (type, item) => ({ kind: "array", type, item });
const object = (type, fields, note = "") => ({ kind: "object", type, fields, note });

const SHAPES = {
  PeerCard: object("PeerCard", {
    userId: string("32-byte hex"),
    publicKey: string("ECDSA P-256 · base64"),
    name: string(),
    bio: string(),
    avatar: string(),
    updatedAt: string("ISO 时间"),
    signature: string("ECDSA P-256"),
  }, "可公开验证的签名资料卡"),
  PeerIdentity: object("PeerIdentity", {
    userId: string(),
    account: string(),
    publicKey: string("base64"),
    hasPrivateKey: boolean("true"),
    sign: fn("sign(data) → Promise<string>"),
    verifySignature: fn("verifySignature(data, signature) → Promise<boolean>"),
  }, "密钥、账号与签名身份"),
  PeerProfile: object("PeerProfile", {
    account: string(),
    identity: ref("PeerIdentity"),
    card: ref("PeerCard"),
    update: fn("update(patch) → Promise<PeerCard>"),
    ensureValid: fn("ensureValid() → Promise<PeerCard>"),
    save: fn("save() → Promise<void>"),
  }, "本机用户的公开资料存储"),
  PeerClient: object("PeerClient", {
    userId: string(),
    account: string(),
    state: string('"idle" | "connecting" | "open" | "reconnecting" | "closed"'),
    connected: boolean(),
    isLeader: boolean(),
    connect: fn("connect(options) → Promise<PeerClient>"),
    close: fn("close() → void"),
  }, "页面与账号级 PeerCore 之间的客户端"),
  Services: object("Services", {
    serve: fn("serve(appId | appIds) → Promise<PeerUser>"),
    find: fn("find(appId, { limit? }) → Promise<Peer[]>"),
    lookup: fn("lookup(appId, { limit? }) → Promise<string[]>"),
    open: fn("open(appId, options?) → PeerService"),
  }, "服务声明与发现"),
  PeerService: object("PeerService", {
    appId: string('"noneos-sns"'),
    store: ref("ServiceStore"),
    serve: fn("serve() → Promise<void>"),
    find: fn("find(options?) → Promise<PeerUser[]>"),
    close: fn("close() → void"),
  }, "一个 SNS 服务句柄"),
  ServiceStore: object("ServiceStore", {
    appId: string('"noneos-sns"'),
    collection: fn("collection(name) → StoreCollection"),
    query: fn("query({ from, authors, collection }) → Promise<Page>"),
    queryPage: fn("queryPage({ from, authors, collection, limit?, cursor? }) → Promise<Page>"),
    get: fn("get(authorId, collection, id) → Promise<Record | null>"),
  }, "Store 查询与记录读取层"),
  SnsPost: object("SnsPost", {
    id: string(),
    authorId: string(),
    title: string(),
    content: string(),
    createdAt: string("ISO 时间"),
    updatedAt: string("ISO 时间"),
    version: number("1"),
    "likedBy?": string("点赞者 userId"),
    record: ref("SignedRecord"),
  }, "Sns 博客文章视图"),
  SignedRecord: object("SignedRecord", {
    appId: string('"noneos-sns"'),
    collection: string('"posts" | "profiles" | "follows" | "likes"'),
    id: string(),
    authorId: string(),
    createdAt: string("ISO 时间"),
    updatedAt: string("ISO 时间"),
    version: number("1"),
    payload: object("payload", {
      v: number("1"),
      title: string(),
      content: string(),
    }, "posts 记录的 payload 形状；其他集合的 payload 不同"),
    signature: string("ECDSA P-256"),
  }, "普通签名 Store 记录"),
  PostPage: object("PostPage", {
    records: array("SnsPost[]", ref("SnsPost")),
    nextCursor: value("Cursor | null", "分页游标"),
  }, "分页结果"),
  FeedPage: object("FeedPage", {
    posts: array("SnsPost[]", ref("SnsPost")),
    errors: array("StoreError[]", ref("StoreError")),
    partial: boolean(),
  }, "广场或关注动态聚合结果"),
  UserPage: object("UserPage", {
    profile: ref("PeerCard"),
    isFollowing: boolean(),
    posts: ref("PostPage"),
    likes: ref("PostPage"),
    errors: array("StoreError[]", ref("StoreError")),
    partial: boolean(),
  }, "sns.user(userId) 的返回值"),
  FollowPage: object("FollowPage", {
    records: array("FollowRecord[]", ref("FollowRecord")),
    nextCursor: value("Cursor | null", "分页游标"),
    errors: array("StoreError[]", ref("StoreError")),
    partial: boolean(),
  }, "sns.followingOf(userId) 的返回值"),
  FollowRecord: object("FollowRecord", {
    userId: string("被关注者的 userId"),
    updatedAt: string("ISO 时间"),
    record: ref("SignedRecord"),
  }, "关注列表中的一条记录"),
  StoreError: object("StoreError", {
    peerId: string("失败的来源"),
    code: string("错误码"),
    message: string(),
  }, "部分来源加载失败时的错误"),
  LikeResult: object("LikeResult", {
    post: ref("SnsPost"),
    liked: boolean("true"),
  }, "sns.like(post) 的返回值"),
  StringArray: array("string[]", string("userId")),
  Boolean: value("boolean", "true | false"),
  Sns: object("Sns", {
    owner: ref("PeerUser"),
    appId: string('"noneos-sns"'),
    service: ref("PeerService"),
    profile: ref("PeerCard"),
    methods: object("methods", {
      serve: fn("serve() → Promise<Sns>"),
      profileOf: fn("profileOf(userId) → Promise<PeerCard | null>"),
      publishProfile: fn("publishProfile() → Promise<PeerCard>"),
      publishPost: fn("publishPost({ title, content }) → Promise<SnsPost>"),
      editPost: fn("editPost(postId, patch) → Promise<SnsPost>"),
      deletePost: fn("deletePost(postId) → Promise<boolean>"),
      myPosts: fn("myPosts({ limit?, cursor? }) → Promise<PostPage>"),
      follow: fn("follow(userId) → Promise<FollowRecord>"),
      unfollow: fn("unfollow(userId) → Promise<boolean>"),
      isFollowing: fn("isFollowing(userId) → Promise<boolean>"),
      following: fn("following() → Promise<string[]>"),
      followingOf: fn("followingOf(userId, options?) → Promise<FollowPage>"),
      user: fn("user(userId, options?) → Promise<UserPage>"),
      likedBy: fn("likedBy(userId, options?) → Promise<PostPage>"),
      square: fn("square(options?) → Promise<FeedPage>"),
      followingFeed: fn("followingFeed(options?) → Promise<FeedPage>"),
      like: fn("like(post) → Promise<LikeResult>"),
      isLiked: fn("isLiked(post) → Promise<boolean>"),
      unlike: fn("unlike(post) → Promise<boolean>"),
      close: fn("close() → void"),
    }, "Sns 的公开方法（全部 async，close 除外）"),
  }, "Sns：SNS 领域层实例"),
  PeerUser: object("PeerUser", {
    id: string("userId"),
    account: string('"my-account"'),
    state: string('"idle" | "connecting" | "open" | "reconnecting" | "closed"'),
    identity: ref("PeerIdentity"),
    card: ref("PeerCard"),
    profile: ref("PeerProfile"),
    client: ref("PeerClient"),
    services: ref("Services"),
    methods: object("methods", {
      connect: fn("connect(options?) → Promise<PeerUser>"),
      updateCard: fn("updateCard(patch) → Promise<PeerCard>"),
      peer: fn("peer(peerId) → Peer"),
      send: fn("send(peerId, data, options?) → Promise<MessageReceipt>"),
      ping: fn("ping(peerId, options?) → Promise<number>"),
      relayStats: fn("relayStats() → Promise<RelayStat[]>"),
      probeNow: fn("probeNow() → Promise<void>"),
      disconnect: fn("disconnect(relay) → Promise<void>"),
      reconnect: fn("reconnect(relay) → Promise<void>"),
      close: fn("close(reason?) → void"),
    }, "PeerUser 的公开方法"),
  }, "本地用户聚合根：身份、资料、Store 与多条 Relay 连接"),
};

const SIMPLE_SHAPES = {
  user: "PeerUser",
  sns: "Sns",
  myCard: "PeerCard",
  card: "PeerCard",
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
  if (spec?.kind === "ref") {
    if (stack.has(spec.name)) {
      return `<div class="obj-leaf"><span class="obj-spacer"></span>${key ? `<span class="obj-key">${escapeHTML(key)}:</span>` : ""}<span class="obj-type">${escapeHTML(spec.name)}</span><span class="obj-preview">↺ 递归引用</span></div>`;
    }
    stack = new Set(stack);
    stack.add(spec.name);
  }
  const keyHTML = key ? `<span class="obj-key">${escapeHTML(key)}</span><span class="obj-punct">:</span>` : "";
  if (shape.kind === "object") {
    const title = shape.note ? ` title="${escapeHTML(shape.note)}"` : "";
    return `<details class="obj-node"${title}><summary>${keyHTML}<span class="obj-type">${escapeHTML(shape.type)}</span><span class="obj-brace">{…}</span></summary><div class="obj-branch">${fieldsHTML(shape.fields, stack)}</div></details>`;
  }
  if (shape.kind === "array") {
    return `<details class="obj-node"><summary>${keyHTML}<span class="obj-type">${escapeHTML(typeLabel(shape))}</span><span class="obj-brace">[…]</span></summary><div class="obj-branch"><div class="obj-array-item"><span class="obj-index">0</span>${nodeHTML(shape.item, "", stack)}</div></div></details>`;
  }
  if (shape.kind === "function") {
    return `<div class="obj-leaf"><span class="obj-spacer"></span>${keyHTML}<span class="obj-fn">ƒ ${escapeHTML(shape.signature)}</span></div>`;
  }
  return `<div class="obj-leaf"><span class="obj-spacer"></span>${keyHTML}<span class="obj-value-type">${escapeHTML(shape.type)}</span>${shape.preview ? `<span class="obj-preview">${escapeHTML(shape.preview)}</span>` : ""}</div>`;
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
    return null;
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
  if (!text.includes("const ")) return;

  const declarations = [];
  const re = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)/g;
  let match;
  while ((match = re.exec(text))) {
    const keyword = locateText(nodes, match.index);
    if (!keyword || keyword.node.parentElement?.closest(".tk-comment, .tk-string")) continue;
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const lineEnd = text.indexOf("\n", match.index);
    const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
    const shapeName = shapeForVariable(match[1], line);
    if (!shapeName) continue;
    const start = match.index + match[0].length - match[1].length;
    const end = start + match[1].length;
    const target = locateText(nodes, start);
    if (!target || end > target.end) continue;
    declarations.push({ target, start: start - target.start, end: end - target.start, name: match[1], shapeName });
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
