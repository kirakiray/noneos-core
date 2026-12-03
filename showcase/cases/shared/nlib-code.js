const escapeHtml = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const token = /(\/\/[^\n]*|#[^\n]*)|(<\/?[A-Za-z][\w-]*|\/?>)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b(const|let|var|await|async|import|from|new|return|if|else|for|of|function|class|true|false|null|undefined)\b|(\b\d+(?:\.\d+)?\b)/g;

function highlight(text) {
  let html = "";
  let last = 0;
  text.replace(token, (match, comment, tag, string, keyword, number, offset) => {
    html += escapeHtml(text.slice(last, offset));
    const kind = comment ? "comment" : tag ? "tag" : string ? "str" : keyword ? "key" : "num";
    html += `<span class="tok-${kind}">${escapeHtml(match)}</span>`;
    last = offset + match.length;
    return match;
  });
  return html + escapeHtml(text.slice(last));
}

export function highlightNlibCode(selector = ".nlib-code") {
  for (const element of document.querySelectorAll(selector)) {
    element.innerHTML = highlight(element.textContent || "");
  }
}
