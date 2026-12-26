/*
 * Added to the end of a design's screen as it is served (never to its stored file): the canvas asks
 * what is at a point, or for the page's whole outline (Layers), and the page answers with elements'
 * words, kinds, CSS paths and boxes. It sets the design's tweaks (`--<id>`, `data-<id>`), hides what
 * the owner hid, tells and shows an element's styles (Properties), and turns a click on a link to another screen, and Play's own keys, into a word to
 * the canvas. The frame is an opaque origin and what it says is only ever text and numbers, checked
 * again by who asked.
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
  const wordsOf = (el, kind) => String(el.getAttribute("aria-label") || el.getAttribute("alt") || (kind === "area" ? "" : el.innerText || el.value || el.getAttribute("placeholder")) || "").slice(0, 200);
  const describe = (el) => {
    const kind = kindOf(el);
    const box = el.getBoundingClientRect();
    return { label: wordsOf(el, kind), kind, selector: pathOf(el), box: { x: box.x, y: box.y, width: box.width, height: box.height } };
  };
  // A path starts at the body's children, or at an id.
  const find = (path) => { try { return document.querySelector(path.startsWith("#") ? path : "body > " + path); } catch { return null; } };
  const read = (style, names) => Object.fromEntries(names.map((p) => [p, style.getPropertyValue(p).slice(0, 400)]));
  const inspect = (paths, names) => paths.map((path) => {
    const el = find(path);
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return { box: { x: box.x, y: box.y, width: box.width, height: box.height }, shown: read(getComputedStyle(el), names), own: el.style ? read(el.style, names) : {} };
  });
  const OUTLINE_MAX = 300;
  const outline = () => {
    const nodes = [];
    const walk = (el, depth) => {
      for (const child of el.children) {
        if (nodes.length >= OUTLINE_MAX) return;
        if (/^(SCRIPT|STYLE|LINK|META|TEMPLATE|BR)$/.test(child.tagName) || getComputedStyle(child).display === "none") continue;
        const one = describe(child);
        nodes.push({ ...one, tag: child.tagName.toLowerCase().slice(0, 20), depth: Math.min(depth, 12) });
        // A button, a line of text or a picture is one layer, whatever it is made of.
        if (one.kind === "area") walk(child, depth + 1);
      }
    };
    walk(document.body, 0);
    return nodes;
  };
  const root = document.documentElement;
  let set = [];
  const tweak = (values) => {
    for (const [id] of set) { root.style.removeProperty("--" + id); root.removeAttribute("data-" + id); }
    set = Array.isArray(values) ? values : [];
    for (const [id, css, value] of set) { root.style.setProperty("--" + id, css); root.setAttribute("data-" + id, value); }
  };
  try { tweak(JSON.parse(decodeURIComponent(location.hash.replace(/^#tweaks=/, "")) || "[]")); } catch {}
  const hidden = document.createElement("style");
  const say = (what) => parent.postMessage(what, "*");
  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data) return;
    const { aftermath, n } = e.data;
    if (aftermath === "tweaks") tweak(e.data.values);
    else if (aftermath === "outline") say({ aftermath: "outlined", n, nodes: outline() });
    else if (aftermath === "hide") {
      hidden.textContent = e.data.selectors.map((s) => (s.startsWith("#") ? s : "body > " + s) + "{visibility:hidden!important}").join("");
      document.head.append(hidden);
    } else if (aftermath === "inspect") say({ aftermath: "inspected", n, all: inspect(e.data.selectors, e.data.names) });
    else if (aftermath === "style") {
      for (const path of e.data.selectors) for (const [name, value] of Object.entries(e.data.set)) find(path)?.style?.setProperty(name, value);
    } else if (aftermath === "pick") {
      let el = document.elementFromPoint(e.data.x, e.data.y);
      el = el?.closest("button, a, [role=button], svg, select, label") ?? el;
      say({ aftermath: "picked", n, target: el && el !== document.body && el !== root ? describe(el) : null });
    }
  });
  addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target.closest("[data-go], a[href]") : null;
    if (!el) return;
    const href = el.getAttribute("href") ?? "";
    const to = el.getAttribute("data-go") ?? /^(?:\\.\\/)?([\\w-]+)\\.html(?:[?#].*)?$/.exec(href)?.[1];
    // A place in the page itself stays the page's; no link takes the frame anywhere else.
    if (to === undefined && href.startsWith("#")) return;
    e.preventDefault();
    if (to !== undefined) say({ aftermath: "go", to });
  });
  addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const typing = e.target instanceof Element && e.target.matches("input, textarea, select, [contenteditable]");
    if (e.key === "Escape" || (!typing && (e.key === "ArrowLeft" || e.key === "ArrowRight"))) say({ aftermath: "key", key: e.key });
  });
})()`;

export const PICKER: Uint8Array = Buffer.from(`\n<script>${SCRIPT}</script>\n`, "utf8");
