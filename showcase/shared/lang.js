// Persist the language of the current directory page so the root entry redirect remembers it.
try {
  localStorage.setItem(
    "lang",
    document.documentElement.lang.startsWith("zh") ? "cn" : "en",
  );
} catch {}
