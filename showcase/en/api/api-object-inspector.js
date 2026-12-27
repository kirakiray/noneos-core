/**
 * Object structure inspector for `const` variables in the API docs.
 * st-markdown code blocks live in shadow DOM. After rendering, wrap `const x` names and callback parameters
 * of known types in buttons; clicking one opens the st-dialog structure tree, where child objects expand
 * level by level using native <details>.
 */

// Variable buttons live inside st-markdown's shadow DOM, so page-level api.css does not reach them.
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
    userId: string("32-byte hex", "userId of the user who owns this profile card"),
    publicKey: string("ECDSA P-256 · base64", "User public key, used to verify the profile signature"),
    name: string("", "Public display name"),
    bio: string("", "Short biography"),
    avatar: string("", "Avatar content or URL"),
    updatedAt: string("ISO time", "Time the profile was last updated"),
    signature: string("ECDSA P-256", "User's signature over this profile"),
  }, "A publicly verifiable signed profile card"),
  PeerIdentity: object("PeerIdentity", {
    id: string("userId", "Alias of userId"),
    userId: string("", "User ID derived from the public key"),
    account: string("", "Local account name"),
    publicKey: string("base64", "ECDSA P-256 public key"),
    hasPrivateKey: boolean("true", "Whether the signing private key is stored locally"),
    sign: fn("sign(data) → Promise<string>", "Sign data with the private key and return the signature"),
    verifySignature: fn("verifySignature(data, signature) → Promise<boolean>", "Verify data and signature with the public key"),
  }, "Keys, account, and signing identity"),
  PeerProfile: object("PeerProfile", {
    account: string("", "The corresponding local account"),
    identity: ref("PeerIdentity", "Signing identity of that account"),
    card: ref("PeerCard", "Current public profile card"),
    update: fn("update(patch) → Promise<PeerCard>", "Merge profile updates and return the new PeerCard"),
    ensureValid: fn("ensureValid() → Promise<PeerCard>", "Ensure the profile card is valid, re-signing if necessary"),
    save: fn("save() → Promise<void>", "Save the current profile card locally"),
  }, "Public profile storage for the local user"),
  PeerClient: object("PeerClient", {
    userId: string("", "userId of the currently signed-in user"),
    account: string("", "Account name of the current login"),
    state: string('"idle" | "connecting" | "open" | "reconnecting" | "closed"', "Connection state with Relay / PeerCore"),
    connected: boolean("", "Whether currently connected"),
    isLeader: boolean("", "Whether this page is the leader connection for this account"),
    connect: fn("connect(options) → Promise<PeerClient>", "Connect to Relay and initialize PeerCore"),
    close: fn("close() → void", "Disconnect and release resources"),
  }, "Client between the page and the account-level PeerCore"),
  Services: object("Services", {
    serve: fn("serve(appId | appIds) → Promise<PeerUser>", "Publicly declare a service for an appId"),
    find: fn("find(appId, { limit? }) → Promise<Peer[]>", "Discover online Peers providing an appId"),
    lookup: fn("lookup(appId, { limit? }) → Promise<string[]>", "Find online user userIds by appId"),
    open: fn("open(appId, options?) → PeerService", "Open the PeerService for an appId"),
  }, "Service declaration and discovery"),
  PeerService: object("PeerService", {
    appId: string('"noneos-sns"', "appId that owns this service"),
    store: ref("ServiceStore", "Service handle used to query the Store"),
    serve: fn("serve() → Promise<void>", "Publicly declare this service"),
    find: fn("find(options?) → Promise<PeerUser[]>", "Find other users providing the same service"),
    close: fn("close() → void", "Close this service and release resources"),
  }, "An SNS service handle"),
  ServiceStore: object("ServiceStore", {
    appId: string('"noneos-sns"', "appId that owns the Store"),
    collection: fn("collection(name) → StoreCollection", "Get the read/write entry point for a collection"),
    query: fn("query({ from, authors, collection }) → Promise<Page>", "Query signed Store records by condition"),
    queryPage: fn("queryPage({ from, authors, collection, limit?, cursor? }) → Promise<Page>", "Query records with cursor pagination"),
    get: fn("get(authorId, collection, id) → Promise<Record | null>", "Read a single record by author, collection, and ID"),
  }, "Store query and record read layer"),
  SnsPost: object("SnsPost", {
    id: string("", "Post ID"),
    authorId: string("", "Author userId"),
    title: string("", "Post title"),
    content: string("", "Post body"),
    createdAt: string("ISO time", "Creation time"),
    updatedAt: string("ISO time", "Time of the last edit"),
    version: number("1", "Edit version number"),
    "likedBy?": string("Liker's userId", "The liker when reading a like snapshot"),
    record: ref("SignedRecord", "The corresponding original signed Store record"),
  }, "Sns blog post view"),
  SignedRecord: object("SignedRecord", {
    appId: string('"noneos-sns"', "appId that owns the record"),
    collection: string('"posts" | "profiles" | "follows" | "likes"', "Collection the record belongs to"),
    id: string("", "Record ID"),
    authorId: string("", "userId of the signing author"),
    createdAt: string("ISO time", "Record creation time"),
    updatedAt: string("ISO time", "Time the record was last updated"),
    version: number("1", "Record version number"),
    payload: object("payload", {
      v: number("1", "Schema version of the payload"),
      title: string("", "Post title"),
      content: string("", "Post body"),
    }, "Business payload; fields differ by collection"),
    signature: string("ECDSA P-256", "Author's signature over the entire record"),
  }, "An ordinary signed Store record"),
  PostPage: object("PostPage", {
    records: array("SnsPost[]", ref("SnsPost", "One post in the page of results"), "List of SnsPost on this page"),
    nextCursor: value("Cursor | null", "Pagination cursor", "Cursor for the next page; null means no more"),
  }, "Paginated result"),
  FeedPage: object("FeedPage", {
    posts: array("SnsPost[]", ref("SnsPost", "One post in the aggregate result"), "Aggregated list of SnsPost"),
    errors: array("StoreError[]", ref("StoreError", "Error from a source that failed to load"), "Errors from sources that failed to load"),
    partial: boolean("", "Whether any source failed, so results may be incomplete"),
  }, "Aggregated result for the square or following feed"),
  UserPage: object("UserPage", {
    profile: ref("PeerCard", "That user's public profile card"),
    isFollowing: boolean("", "Whether I currently follow that user"),
    followingCount: number("", "How many users that user follows (cached in the profile's stats)"),
    posts: ref("PostPage", "Blog posts published by that user"),
    likes: ref("PostPage", "Posts explicitly liked by that user"),
    errors: array("StoreError[]", ref("StoreError", "Error from a source that failed to load"), "Errors from sources that failed to load"),
    partial: boolean("", "Whether any source failed, so results may be incomplete"),
  }, "Return value of sns.user(userId)"),
  FollowPage: object("FollowPage", {
    records: array("FollowRecord[]", ref("FollowRecord", "One record in the follow list"), "Records of users being followed"),
    nextCursor: value("Cursor | null", "Pagination cursor", "Cursor for the next page; null means no more"),
    errors: array("StoreError[]", ref("StoreError", "Error from a source that failed to load"), "Errors from sources that failed to load"),
    partial: boolean("", "Whether any source failed, so results may be incomplete"),
  }, "Return value of sns.followingOf(userId)"),
  FollowRecord: object("FollowRecord", {
    userId: string("userId of the followed user", "The user being followed"),
    updatedAt: string("ISO time", "Time the follow relationship was updated"),
    record: ref("SignedRecord", "Original signed follow record"),
  }, "One record in a follow list"),
  StoreError: object("StoreError", {
    peerId: string("Failing source peer, optional", "Data source that failed to load"),
    code: string("Error code, optional", "Error category code"),
    message: string("", "Error description"),
  }, "Error when some sources fail to load"),
  LikeResult: object("LikeResult", {
    post: ref("SnsPost", "Snapshot of the liked post"),
    liked: boolean("true", "Whether the post is in the liked state after this call"),
  }, "Return value of sns.like(post)"),
  StringArray: array("string[]", string("userId", "userId of a followed user"), "List of userIds"),
  Boolean: value("boolean", "true | false", "Primitive boolean value"),
  Sns: object("Sns", {
    owner: ref("PeerUser", "Local user that owns this Sns instance"),
    appId: string('"noneos-sns"', "SNS namespace; defaults to noneos-sns"),
    service: ref("PeerService", "Store service handle for SNS"),
    profile: ref("PeerCard", "Current user's own public profile card"),
    methods: object("methods", {
      serve: fn("serve() → Promise<Sns>", "Publish the profile and declare the SNS service"),
      profileOf: fn("profileOf(userId) → Promise<PeerCard | null>", "Read a user's published profile card"),
      publishProfile: fn("publishProfile() → Promise<PeerCard>", "Publish the current profile card to the profiles collection"),
      publishPost: fn("publishPost({ title, content }) → Promise<SnsPost>", "Publish a signed blog post"),
      editPost: fn("editPost(postId, patch) → Promise<SnsPost>", "Edit one of your own blog posts"),
      deletePost: fn("deletePost(postId) → Promise<boolean>", "Delete one of your own blog posts; returns whether it succeeded"),
      myPosts: fn("myPosts({ limit?, cursor? }) → Promise<PostPage>", "Read your own blog posts page by page"),
      follow: fn("follow(userId) → Promise<FollowRecord>", "Follow a user and write a signed follows record"),
      unfollow: fn("unfollow(userId) → Promise<boolean>", "Unfollow a user; returns whether the record was deleted"),
      isFollowing: fn("isFollowing(userId) → Promise<boolean>", "Check whether I follow that user"),
      following: fn("following() → Promise<string[]>", "Return the list of userIds I follow"),
      followingOf: fn("followingOf(userId, options?) → Promise<FollowPage>", "Read page by page whom any user follows"),
      user: fn("user(userId, options?) → Promise<UserPage>", "Read a user's profile, following count, posts, and likes"),
      likedBy: fn("likedBy(userId, options?) → Promise<PostPage>", "Read posts explicitly liked by a user"),
      square: fn("square(options?) → Promise<FeedPage>", "Read the aggregated posts for the square"),
      followingFeed: fn("followingFeed(options?) → Promise<FeedPage>", "Read the aggregated posts of users I follow"),
      like: fn("like(post) → Promise<LikeResult>", "Like a post and save a signed snapshot"),
      isLiked: fn("isLiked(post) → Promise<boolean>", "Check whether I have liked that post"),
      unlike: fn("unlike(post) → Promise<boolean>", "Unlike a post; returns whether the record was deleted"),
      close: fn("close() → void", "Close the SNS instance and release the service"),
    }, "Public methods of Sns (all async except close)"),
  }, "Sns: the SNS domain layer instance"),
  PeerUser: object("PeerUser", {
    id: string("userId", "Alias of userId"),
    account: string('"my-account"', "Local account name"),
    state: string('"idle" | "connecting" | "open" | "reconnecting" | "closed"', "Connection state of PeerUser"),
    identity: ref("PeerIdentity", "Signing identity of the current account"),
    card: ref("PeerCard", "Current user's public profile card"),
    profile: ref("PeerProfile", "Local profile management object"),
    client: ref("PeerClient", "Underlying PeerClient connection client"),
    services: ref("Services", "Entry point for service declaration and discovery"),
    methods: object("methods", {
      connect: fn("connect(options?) → Promise<PeerUser>", "Connect to Relay and prepare PeerCore"),
      updateCard: fn("updateCard(patch) → Promise<PeerCard>", "Update the local user's profile card"),
      peer: fn("peer(peerId) → Peer", "Get the Peer handle for a peerId"),
      send: fn("send(peerId, data, options?) → Promise<MessageReceipt>", "Send data to the specified peer via Relay"),
      ping: fn("ping(peerId, options?) → Promise<number>", "Probe round-trip latency to the specified peer"),
      relayStats: fn("relayStats() → Promise<RelayStat[]>", "Read statistics for current Relay connections"),
      probeNow: fn("probeNow() → Promise<RelayStat[]>", "Probe Relays immediately and return the latest statistics"),
      disconnect: fn("disconnect(relay) → Promise<void>", "Disconnect the specified Relay"),
      reconnect: fn("reconnect(relay) → Promise<boolean>", "Reconnect the specified Relay; returns whether it succeeded"),
      close: fn("close(reason?) → void", "Close user connections and release resources"),
    }, "Public methods of PeerUser"),
  }, "Local user aggregate root: identity, profile, Store, and multiple Relay connections"),
  Peer: object("Peer", {
    id: string("userId", "userId of the remote user"),
    userId: string("", "Alias of id"),
    state: string('"idle" | "connecting" | "open" | "closed"', "Session state with the peer"),
    card: ref("PeerCard", "Most recently received peer profile card; may be null before the session is established"),
    rtt: value("number | null", "ms", "Round-trip latency of the most recent ping"),
    transport: string('"relay" | "rtc"', "Current primary link"),
    methods: object("methods", {
      on: fn("on(event, handler) → unsubscribe", "Subscribe to message / card / state / error"),
      send: fn("send(data, options?) → Promise<MessageReceipt>", "Send binary data to the peer"),
      sendText: fn("sendText(text) → Promise<MessageReceipt>", "Send UTF-8 text"),
      sendJson: fn("sendJson(value) → Promise<MessageReceipt>", "Send JSON data"),
      ping: fn("ping(options?) → Promise<number>", "Measure round-trip latency and update rtt"),
    }, "Public methods of Peer"),
  }, "Remote user handle"),
  PeerMessage: object("PeerMessage", {
    from: string("userId", "Sender userId"),
    to: string("userId", "Recipient userId"),
    seq: value("number | null", "", "Reliable message sequence number within the session; may be null"),
    via: string('"relay" | "rtc"', "Channel this message actually traveled through"),
    receivedAt: number("millisecond timestamp", "Local time the message was received"),
    data: value("Uint8Array", "Copy of the raw bytes", "Message content (each read returns a copy)"),
    byteLength: number("", "Message size in bytes"),
    text: string("UTF-8 decoded", "Message text decoded as UTF-8"),
    json: fn("json() → any", "Parse data as JSON"),
  }, "A received message"),
  PeerCredential: object("PeerCredential", {
    type: string('"PeerCredential"', "Credential type marker"),
    version: number("1", "Credential format version"),
    issuerId: string("userId", "Issuer's userId"),
    issuerPublicKey: string("SPKI base64", "Issuer public key, used directly for verification"),
    subjectId: string("userId", "User ID of the subject described by the credential"),
    data: object("data", {
      appId: string('"noneos-blog"', "Example: application appId"),
      scopes: array("string[]", string("scope", "Permission string"), "Example: list of permissions"),
      level: number("3", "Example: level"),
    }, "Application-defined data; this structure is an example and applications may define their own"),
    issuedAt: number("1797221504555", "Issue time (millisecond timestamp)"),
    signature: string("base64", "ECDSA signature over the canonicalized payload"),
  }, "An independently verifiable custom credential"),
  PeerSession: object("PeerSession", {
    state: string('"new" | "open" | "closed"', "Session state"),
    receivedThrough: number("", "seq delivered in order so far"),
    rtt: value("number | null", "ms", "Round-trip latency of the most recent ping"),
    pendingCount: number("", "Number of messages waiting for ACK"),
    link: value("Link", "Underlying communication link", "Current primary link, Relay or RTC"),
    methods: object("methods", {
      start: fn("start() → PeerSession", "Bind the link and start the session"),
      send: fn("send(data, options?) → Promise<SendResult>", "Send reliably; resolves after ACK is received"),
      onMessage: fn("onMessage(handler) → unsubscribe", "Register a message callback; returns an unsubscribe function"),
      onClose: fn("onClose(handler) → unsubscribe", "Register a close callback; returns an unsubscribe function"),
      ping: fn("ping({ timeout? }) → Promise<number>", "Send PING and return the RTT"),
      resync: fn("resync() → void", "Reset sequence spaces on both sides, for key rotation"),
      replaceLink: fn("replaceLink(link) → void", "Replace the primary link and resend unacknowledged messages with their original seq"),
      close: fn("close(reason?) → void", "Close the session and clear timers"),
    }, "Public methods of PeerSession"),
  }, "Reliable session between a pair of users; usually held internally by PeerCore"),
  StoreCollection: object("StoreCollection", {
    name: string('"posts"', "Collection name"),
    put: fn("put(payload, { id? }) → Promise<StoreRecord>", "Write or update a signed record"),
    getLocal: fn("getLocal(id) → Promise<StoreRecord | null>", "Read the current user's local record"),
    listLocal: fn("listLocal(options?) → Promise<StoreRecord[]>", "Read local records page by page"),
    delete: fn("delete(id) → Promise<StoreRecord>", "Write a tombstone to delete the record"),
    pruneTombstones: fn("pruneTombstones(options?) → Promise<PruneResult>", "Clean up expired deletion records"),
  }, "Local read/write entry point for a collection"),
  StorePage: object("StorePage", {
    records: array("StoreRecord[]", ref("StoreRecord", "A record on this page"), "Signed records on this page"),
    nextCursor: value("Cursor | null", "Pagination cursor", "Cursor for the next page; null means no more"),
    errors: array("StoreError[]", ref("StoreError", "Error from a source that failed to load"), "Errors from sources that failed to load"),
    partial: boolean("", "Whether any source failed, so results may be incomplete"),
  }, "Paginated result of ServiceStore.queryPage()"),
  StoreRecord: object("StoreRecord", {
    appId: string("", "Owning appId"),
    collection: string("", "Owning collection"),
    id: string("", "Record ID"),
    authorId: string("userId", "Signing author"),
    publicKey: string("base64", "Author public key"),
    createdAt: string("ISO time", "Record creation time"),
    updatedAt: string("ISO time", "Last update time"),
    version: number("1", "Record version number"),
    payload: value("object", "Arbitrary JSON data", "Business payload, defined by the writer"),
    signature: string("ECDSA P-256", "Author's signature over the record"),
  }, "Signed record of ServiceStore / StoreCollection"),
  RelayStat: object("RelayStat", {
    url: string("ws://…", "Address of this Relay"),
    state: string('"open"', "Current Relay state"),
    rtt: number("ms", "Probe latency"),
    samples: number("", "Number of valid probe samples"),
    failures: number("", "Number of failed probes"),
    attempts: number("", "Total number of probes"),
    failureRate: number("0..1", "Failure rate"),
  }, "Statistics for one Relay connection"),
  MessageReceipt: object("MessageReceipt", {
    to: string("userId", "Recipient userId"),
    seq: value("number | null", "", "Reliable message sequence number within the session"),
    acked: boolean("", "Whether the peer has ACKed"),
    attempts: number("1", "Number of send attempts"),
  }, "Receipt returned by the Peer.send methods"),
  PeerArray: array("Peer[]", ref("Peer", "A remote user handle"), "List of Peers"),
  RelayStatArray: array("RelayStat[]", ref("RelayStat", "Statistics for one Relay connection"), "List of currently open Relays"),
  StringValue: string("", "Primitive string value"),
  NumberValue: number("", "Primitive number value"),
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
      return `<div class="obj-leaf"><span class="obj-spacer"></span>${key ? `<span class="obj-key">${escapeHTML(key)}:</span>` : ""}<span class="obj-type">${escapeHTML(spec.name)}</span><span class="obj-preview">↺ recursive reference</span></div>`;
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
      button.setAttribute("aria-label", `View object structure of ${item.name}`);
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
