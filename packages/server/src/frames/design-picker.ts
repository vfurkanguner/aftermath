/*
 * Added to the end of a design's screen as it is served (never to its stored file): the canvas asks
 * what is at a point, the page answers with the element's words, kind, CSS path and box. The frame
 * is an opaque origin and the answer is only ever text and numbers, checked again by who asked.
 */
const SCRIPT = `(() => {
  const KINDS = { A: "link", BUTTON: "button", INPUT: "field", SELECT: "field", TEXTAREA: "field", IMG: "image", SVG: "image", CANVAS: "image", VIDEO: "image" };
  const kindOf = (el) => {
    if (el.getAttribute("role") === "button" || (el.tagName === "INPUT" && /^(button|submit|reset)$/.test(el.type))) return "button";
    const tag = el.tagName.toUpperCase();
    if (KINDS[tag]) return KINDS[tag];
    if (/^H[1-6]$/.test(tag)) return "heading";
    return [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim() !== "") ? "text" : "area";
  };
  const pathOf = (el) => {
    const parts = [];
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(at.id) && document.querySelectorAll("#" + at.id).length === 1) { parts.unshift("#" + at.id); break; }
      const same = [...(at.parentElement?.children ?? [])].filter((c) => c.tagName === at.tagName);
      parts.unshift(at.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(at) + 1) + ")" : ""));
    }
    return parts.join(" > ");
  };
  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || e.data.aftermath !== "pick") return;
    let el = document.elementFromPoint(e.data.x, e.data.y);
    el = el?.closest("button, a, [role=button], svg, select, label") ?? el;
    let target = null;
    if (el && el !== document.body && el !== document.documentElement) {
      const kind = kindOf(el);
      const words = el.getAttribute("aria-label") || el.getAttribute("alt") || (kind === "area" ? "" : el.innerText || el.value || el.getAttribute("placeholder")) || "";
      const box = el.getBoundingClientRect();
      target = { label: String(words).slice(0, 200), kind, selector: pathOf(el), box: { x: box.x, y: box.y, width: box.width, height: box.height } };
    }
    parent.postMessage({ aftermath: "picked", n: e.data.n, target }, "*");
  });
})()`;

export const PICKER: Uint8Array = Buffer.from(`\n<script>${SCRIPT}</script>\n`, "utf8");
