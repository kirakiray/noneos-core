// Pages are served from /cn/ or /en/; persist the active language for the root redirect.
try {
  localStorage.setItem("lang", document.documentElement.lang.startsWith("zh") ? "cn" : "en");
} catch {}

const load = lm(import.meta);

await load("/nlib/nos-version/nos-version.html");

document.querySelectorAll(".lib-card code").forEach((node) => {
  const text = node.textContent || "";
  const kind = text.startsWith("<")
    ? "code-tag"
    : text.includes("(")
      ? "code-fn"
      : text.startsWith("/") || text.includes("/")
        ? "code-path"
        : /\.(json|js|html)$/.test(text)
          ? "code-file"
          : "";
  if (kind) node.classList.add(kind);
});

try {
  const { ensureIdentity } = await import("/nos/peer/identity-store.js");
  const identity = await ensureIdentity();
  const peerId = $("#peer-id");
  if (peerId) peerId.text = identity.userId;
} catch (err) {
  console.warn("peer identity unavailable:", err);
  const peerId = $("#peer-id");
  if (peerId) peerId.text = "unavailable";
}

(async () => {
  const loadingElement = $("#loading");
  if (loadingElement) {
    loadingElement.css = {
      opacity: "0",
      transition: "opacity 0.35s ease-out",
    };
    setTimeout(() => {
      loadingElement.css = { display: "none" };
    }, 350);
  }
})();