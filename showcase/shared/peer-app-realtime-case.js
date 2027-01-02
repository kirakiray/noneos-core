/**
 * 案例 08（应用级实时消息）的中英文共用演示逻辑。
 * 页面只需要提供 locale；文案与步骤代码在模块内维护。
 */
import { PeerUser } from "/nos/peer/index.js";

const RELAY = "ws://localhost:8081";
const APP_ID = "noneos-case-realtime";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TEXTS = {
  cn: {
    wizardUrl: "/showcase/cn/cases/wizard.js",
    caseUrl: "/showcase/cn/cases/peer-app-realtime/index.html",
    running: "运行中",
    failed: "运行失败",
    connectTitle: "应用通道已打开",
    connectStatus: "应用通道已打开",
    messageTitle: "B 收到应用消息",
    messageStatus: "消息已送达",
    messageTimeout: "B 没有在 2.5 秒内收到应用消息",
    claimTitle: "owner 与本地广播",
    claimStatus: "claim 完成",
    ownerSuffix: "（当前标签页）",
    ownerEvents: "owner 事件 ·",
    tabCount: "本机 tab 广播收到的条数 ·",
    openNewTab: "在新标签页打开本案例 ↗",
    largeTitle: "B 收到大消息",
    largeStatus: "大消息已送达",
    largeTimeout: "B 没有在 3 秒内收到大消息",
    verified: "校验 ✓",
    mismatch: "校验 ✗",
    progressUnit: "次",
    elapsed: "耗时",
    steps: [
      { title: "连接并打开应用", description: "openApp(appId)" },
      { title: "发送二进制 + meta", description: "send / on message" },
      { title: "多标签页协作", description: "claim + broadcast" },
      { title: "发送大消息", description: "sendLarge + progress" },
    ],
    codeTitles: {
      open: "打开应用通道",
      send: "发送二进制 + meta",
      claim: "claim + broadcast",
      large: "发送大消息",
    },
    code: {
      open: `const userA = await PeerUser.ensure("case-realtime-a");
const userB = await PeerUser.ensure("case-realtime-b");
await Promise.all([
  userA.connect("ws://localhost:8081"),
  userB.connect("ws://localhost:8081"),
]);

const gameA = userA.openApp("noneos-case-realtime");
const gameB = userB.openApp("noneos-case-realtime");

console.log(gameA.limits.maxMessageBytes); // 16384`,
      send: `gameB.on("message", (msg) => {
  // msg.data 始终是 Uint8Array，msg.meta 是普通对象
  console.log(msg.channel, msg.meta, [...msg.data]);
  // 文本消息：new TextDecoder().decode(msg.data)
});

// payload 支持 Uint8Array / ArrayBuffer / string / 普通对象（JSON 编码）
const receipt = await gameA.send(userB.id, new Uint8Array([1, 2, 3, 4]), {
  channel: "state",
  reliable: true,
  meta: { region: "north", tick: 1 },
});

console.log(receipt.acked);`,
      claim: `const { owner } = await gameA.claim();

gameA.on("owner", ({ owner }) => {
  console.log("this tab owner:", owner);
});

gameA.broadcast(new Uint8Array([9, 9]), { meta: { sync: true } });

// 本机其他标签页
gameA.on("tab", (msg) => {
  console.log(msg.data, msg.meta);
});`,
      large: `gameB.on("message", (msg) => {
  if (msg.large) console.log("large:", msg.data.byteLength, msg.meta);
});

const receipt = await gameA.sendLarge(userB.id, new Uint8Array(512 * 1024), {
  channel: "map",
  meta: { name: "map.bin" },
  timeout: 15000,
  signal: controller.signal, // 可选取消
  onProgress: ({ sent, total, percent, chunksSent, chunksTotal, bytesPerSecond }) => {
    console.log(percent, chunksSent, "/", chunksTotal);
  },
});

console.log(receipt); // { id, bytes, chunks, acked: true }`,
    },
  },
  en: {
    wizardUrl: "/showcase/en/cases/wizard.js",
    caseUrl: "/showcase/en/cases/peer-app-realtime/index.html",
    running: "Running",
    failed: "Failed",
    connectTitle: "App channel is open",
    connectStatus: "App channel is open",
    messageTitle: "B received an app message",
    messageStatus: "Message delivered",
    messageTimeout: "B did not receive the app message within 2.5s",
    claimTitle: "Owner and local broadcast",
    claimStatus: "Claim done",
    ownerSuffix: "(this tab)",
    ownerEvents: "owner events ·",
    tabCount: "local tab broadcasts received ·",
    openNewTab: "Open this case in a new tab ↗",
    largeTitle: "B received the large message",
    largeStatus: "Large message delivered",
    largeTimeout: "B did not receive the large message within 3s",
    verified: "verified ✓",
    mismatch: "mismatch ✗",
    progressUnit: "",
    elapsed: "elapsed",
    steps: [
      { title: "Connect and open the app", description: "openApp(appId)" },
      { title: "Send binary + meta", description: "send / on message" },
      { title: "Multi-tab collaboration", description: "claim + broadcast" },
      { title: "Send large messages", description: "sendLarge + progress" },
    ],
    codeTitles: {
      open: "Open the app channel",
      send: "Send binary + meta",
      claim: "claim + broadcast",
      large: "Send a large message",
    },
    code: {
      open: `const userA = await PeerUser.ensure("case-realtime-a");
const userB = await PeerUser.ensure("case-realtime-b");
await Promise.all([
  userA.connect("ws://localhost:8081"),
  userB.connect("ws://localhost:8081"),
]);

const gameA = userA.openApp("noneos-case-realtime");
const gameB = userB.openApp("noneos-case-realtime");

console.log(gameA.limits.maxMessageBytes); // 16384`,
      send: `gameB.on("message", (msg) => {
  // msg.data is always a Uint8Array, msg.meta is a plain object
  console.log(msg.channel, msg.meta, [...msg.data]);
  // text message: new TextDecoder().decode(msg.data)
});

// payload supports Uint8Array / ArrayBuffer / string / plain object (JSON encoded)
const receipt = await gameA.send(userB.id, new Uint8Array([1, 2, 3, 4]), {
  channel: "state",
  reliable: true,
  meta: { region: "north", tick: 1 },
});

console.log(receipt.acked);`,
      claim: `const { owner } = await gameA.claim();

gameA.on("owner", ({ owner }) => {
  console.log("this tab owner:", owner);
});

gameA.broadcast(new Uint8Array([9, 9]), { meta: { sync: true } });

// Other tabs on this machine
gameA.on("tab", (msg) => {
  console.log(msg.data, msg.meta);
});`,
      large: `gameB.on("message", (msg) => {
  if (msg.large) console.log("large:", msg.data.byteLength, msg.meta);
});

const receipt = await gameA.sendLarge(userB.id, new Uint8Array(512 * 1024), {
  channel: "map",
  meta: { name: "map.bin" },
  timeout: 15000,
  signal: controller.signal, // optional cancel
  onProgress: ({ sent, total, percent, chunksSent, chunksTotal, bytesPerSecond }) => {
    console.log(percent, chunksSent, "/", chunksTotal);
  },
});

console.log(receipt); // { id, bytes, chunks, acked: true }`,
    },
  },
};

export async function startPeerAppRealtimeCase({ locale = "cn" } = {}) {
  const text = TEXTS[locale] ?? TEXTS.cn;
  const {
    createCaseWizard,
    createCodeHistory,
    createStepResults,
    setStatus,
  } = await import(text.wizardUrl);
  const $ = globalThis.$;
  const codeHistory = createCodeHistory($("#case-code"));
  const status = $("#case-status");
  const resultSteps = createStepResults($("#case-result"), text.connectTitle);
  const escapeHtml = (value) => String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

  let userA;
  let userB;
  let gameA;
  let gameB;
  let listening = false;
  let messages = [];
  let largeMessages = [];
  let tabMessages = [];
  let ownerEvents = [];

  function attachHandlers() {
    if (listening) return;
    gameB.on("message", (msg) => {
      if (msg.large) {
        largeMessages.push({
          from: msg.from,
          channel: msg.channel,
          size: msg.data.byteLength,
          meta: msg.meta,
          large: msg.large,
          via: msg.via,
          first: msg.data[0],
          last: msg.data[msg.data.byteLength - 1],
        });
        return;
      }
      messages.push({
        from: msg.from,
        channel: msg.channel,
        data: [...msg.data],
        meta: msg.meta,
        reliable: msg.reliable,
        via: msg.via,
      });
    });
    gameA.on("tab", (msg) => {
      tabMessages.push({
        fromTab: msg.fromTab,
        data: [...msg.data],
        meta: msg.meta,
      });
    });
    gameA.on("owner", ({ owner }) => ownerEvents.push(owner));
    listening = true;
  }

  async function connect() {
    if (userA && userB && gameA && gameB) return;
    userA = userA ?? await PeerUser.ensure("case-realtime-a");
    userB = userB ?? await PeerUser.ensure("case-realtime-b");
    await Promise.all([userA.connect(RELAY), userB.connect(RELAY)]);
    gameA = gameA ?? userA.openApp(APP_ID);
    gameB = gameB ?? userB.openApp(APP_ID);
    attachHandlers();
    await sleep(80);
  }

  async function waitFor(predicate, timeout = 2500) {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeout) return false;
      await sleep(30);
    }
    return true;
  }

  async function showConnect() {
    await connect();
    resultSteps.set(0, text.connectTitle, `
      <div class="case-profile">
        <div class="case-profile-name">${escapeHtml(APP_ID)}</div>
        <div class="case-code-inline">A · ${escapeHtml(userA.id.slice(0, 18))}…</div>
        <div class="case-code-inline">B · ${escapeHtml(userB.id.slice(0, 18))}…</div>
        <div class="case-code-inline">maxMessageBytes · ${escapeHtml(gameA.limits.maxMessageBytes)}</div>
        <div class="case-code-inline">A owner · ${gameA.owner ? "true" : "false"}</div>
      </div>`);
  }

  async function send() {
    await connect();
    messages = [];
    await gameA.send(userB.id, new Uint8Array([1, 2, 3, 4]), {
      channel: "state",
      reliable: true,
      meta: { region: "north", tick: 1 },
    });
    if (!(await waitFor(() => messages.length > 0))) {
      throw new Error(text.messageTimeout);
    }
    const msg = messages.at(-1);
    resultSteps.set(1, text.messageTitle, `
      <div class="case-profile">
        <div class="case-profile-name">message</div>
        <div class="case-code-inline">from · ${escapeHtml(msg.from.slice(0, 18))}…</div>
        <div class="case-code-inline">channel · ${escapeHtml(msg.channel)}</div>
        <div class="case-code-inline">data · [${escapeHtml(msg.data.join(", "))}]</div>
        <div class="case-code-inline">meta · ${escapeHtml(JSON.stringify(msg.meta))}</div>
        <div class="case-code-inline">reliable · ${msg.reliable} · via ${escapeHtml(msg.via)}</div>
      </div>`);
  }

  async function claimAndBroadcast() {
    await connect();
    tabMessages = [];
    ownerEvents = [];
    const claim = await gameA.claim();
    gameA.broadcast(new Uint8Array([9, 9]), { meta: { sync: true } });
    await sleep(150);
    resultSteps.set(2, text.claimTitle, `
      <div class="case-profile">
        <div class="case-profile-name">claim()</div>
        <div class="case-code-inline">owner · ${claim.owner ? "true" : "false"}${text.ownerSuffix}</div>
        <div class="case-code-inline">gameA.owner · ${gameA.owner ? "true" : "false"}</div>
        <div class="case-code-inline">${text.ownerEvents} ${escapeHtml(ownerEvents.join(", ") || "—")}</div>
        <div class="case-code-inline">${text.tabCount} ${tabMessages.length}</div>
        <div class="case-code-inline"><a href="${text.caseUrl}" target="_blank" rel="noopener">${text.openNewTab}</a></div>
      </div>`);
  }

  async function sendLargeDemo() {
    await connect();
    largeMessages = [];
    const size = 512 * 1024;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = i % 251;
    const progress = [];
    const startedAt = performance.now();
    const receipt = await gameA.sendLarge(userB.id, bytes, {
      channel: "map",
      meta: { name: "map.bin", size },
      timeout: 15000,
      onProgress: (p) => progress.push({
        percent: p.percent,
        sent: p.sent,
        chunksSent: p.chunksSent,
        chunksTotal: p.chunksTotal,
      }),
    });
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (!(await waitFor(() => largeMessages.length > 0, 3000))) {
      throw new Error(text.largeTimeout);
    }
    const msg = largeMessages.at(-1);
    const verified = msg.size === size
      && msg.first === 0
      && msg.last === bytes[size - 1]
      && msg.large === true;
    resultSteps.set(3, text.largeTitle, `
      <div class="case-profile">
        <div class="case-profile-name">${escapeHtml(msg.meta?.name ?? "large")}</div>
        <div class="case-code-inline">data · ${escapeHtml(size)} bytes · ${verified ? text.verified : text.mismatch}</div>
        <div class="case-code-inline">chunks · ${escapeHtml(receipt.chunks)} · progress ${escapeHtml(progress.length)} ${text.progressUnit}</div>
        <div class="case-code-inline">${text.elapsed} · ${elapsedMs} ms · ${(size / 1024 / 1024 / (elapsedMs / 1000 || 1)).toFixed(2)} MiB/s</div>
        <div class="case-code-inline">meta · ${escapeHtml(JSON.stringify(msg.meta))}</div>
        <div class="case-code-inline">large · ${msg.large} · via ${escapeHtml(msg.via)} · acked ${receipt.acked}</div>
      </div>`);
  }

  const wizard = createCaseWizard({
    steps: text.steps,
    railElement: $("#case-rail"),
    stepElements: document.querySelectorAll(".case-step"),
    prevButton: $("#case-prev"),
    nextButton: $("#case-next"),
    progressElement: $("#case-progress"),
    counterElement: $("#case-counter"),
    async onEnter(index) {
      try {
        setStatus(status, text.running, "busy");
        if (index === 0) {
          codeHistory.set(index, text.codeTitles.open, text.code.open);
          await showConnect();
          setStatus(status, text.connectStatus, "ok");
          return;
        }
        if (index === 1) {
          codeHistory.set(index, text.codeTitles.send, text.code.send);
          await send();
          setStatus(status, text.messageStatus, "ok");
          return;
        }
        if (index === 2) {
          codeHistory.set(index, text.codeTitles.claim, text.code.claim);
          await claimAndBroadcast();
          setStatus(status, text.claimStatus, "ok");
          return;
        }
        if (index === 3) {
          codeHistory.set(index, text.codeTitles.large, text.code.large);
          await sendLargeDemo();
          setStatus(status, text.largeStatus, "ok");
        }
      } catch (error) {
        setStatus(status, error?.message || String(error), "err");
        resultSteps.set(index, text.failed, `<div class="case-result-empty">${escapeHtml(error?.message || error)}</div>`);
      }
    },
  });

  wizard.start();
}
