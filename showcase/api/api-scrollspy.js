/**
 * API 文档左侧导航的 scrollspy。
 * 使用 aria-current="location" 标记当前阅读的章节，DOM 结构与样式由各 API 页面复用。
 */

const nav = document.querySelector(".api-nav");
if (nav) {
  const links = [...nav.querySelectorAll('a[href^="#"]')];
  const items = links
    .map((link) => ({
      link,
      section: document.getElementById(decodeURIComponent(link.hash.slice(1))),
    }))
    .filter((item) => item.section);

  if (items.length > 0) {
    let frame = 0;
    let activeId = "";

    const setActive = (id) => {
      if (!id || id === activeId) return;
      activeId = id;
      for (const { link, section } of items) {
        if (section.id === id) link.setAttribute("aria-current", "location");
        else if (link.getAttribute("aria-current") === "location") link.removeAttribute("aria-current");
      }
    };

    const update = () => {
      frame = 0;
      const atBottom = window.innerHeight + window.scrollY
        >= document.documentElement.scrollHeight - 2;
      const active = atBottom ? items.at(-1).section : items
        .filter(({ section }) => section.getBoundingClientRect().top <= 140)
        .at(-1)?.section || items[0].section;
      setActive(active.id);
    };

    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(update);
    };

    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("hashchange", schedule);
    nav.addEventListener("click", (event) => {
      const link = event.target.closest('a[href^="#"]');
      if (link) setActive(decodeURIComponent(link.hash.slice(1)));
    });

    if ("ResizeObserver" in window) {
      new ResizeObserver(schedule).observe(document.querySelector(".api-doc") || document.body);
    }
    document.fonts?.ready.then(schedule).catch(() => {});
    schedule();
    window.addEventListener("load", schedule, { once: true });
  }
}
