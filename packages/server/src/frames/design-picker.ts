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
  // How far a placed element itself goes as it grows: none held by its left, all of it by its right, half by its middle.
  const pullOf = (el, position) => {
    if (!el.style || !/^(absolute|fixed)$/.test(position)) return { x: 0, y: 0 };
    const was = el.getAttribute("style");
    const at = (by) => {
      el.style.setProperty("transition", "none", "important");
      el.style.setProperty("box-sizing", "border-box", "important");
      el.style.setProperty("width", 100 + by + "px", "important");
      el.style.setProperty("height", 100 + by + "px", "important");
      return el.getBoundingClientRect();
    };
    const [a, b] = [at(0), at(20)];
    const back = () => (was === null ? el.removeAttribute("style") : el.setAttribute("style", was));
    // Laid out as it was before its own transition is back: it would play.
    back();
    el.style.setProperty("transition", "none", "important");
    el.getBoundingClientRect();
    back();
    const part = (from, to, size) => (size > 0 ? (to - from) / size : 0);
    return { x: part(a.x, b.x, b.width - a.width), y: part(a.y, b.y, b.height - a.height) };
  };
  const inspect = (paths, names) => paths.map((path) => {
    const el = find(path);
    if (!el) return null;
    const box = el.getBoundingClientRect();
    const shown = getComputedStyle(el);
    return { box: { x: box.x, y: box.y, width: box.width, height: box.height }, shown: read(shown, names), own: el.style ? read(el.style, names) : {}, pull: pullOf(el, shown.position) };
  });
  const OUTLINE_MAX = 300;
  const NO_LAYER = /^(SCRIPT|STYLE|LINK|META|TEMPLATE|BR)$/i;
  const node = (el, depth = 0) => ({ ...describe(el), tag: el.tagName.toLowerCase().slice(0, 20), depth });
  // Every layer beside it, itself too: what the server counts when one moves (screen-html.ts).
  const beside = (el) => [...(el.parentElement?.children ?? [])].filter((c) => !NO_LAYER.test(c.tagName));
  const seenOnly = (all) => all.filter((c) => getComputedStyle(c).display !== "none");
  const near = (path, how) => {
    const el = find(path);
    if (!el) return [];
    if (how === "parent") return el.parentElement && el.parentElement !== document.body && el.parentElement !== root ? [node(el.parentElement)] : [];
    if (how === "children") return seenOnly([...el.children].filter((c) => !NO_LAYER.test(c.tagName))).slice(0, OUTLINE_MAX).map((c) => node(c));
    const all = seenOnly(beside(el));
    if (how === "siblings") return all.slice(0, OUTLINE_MAX).map((c) => node(c));
    const next = all[(all.indexOf(el) + (how === "next" ? 1 : -1) + all.length) % all.length];
    return next ? [node(next)] : [];
  };
  const reorder = (path, by) => {
    const el = find(path);
    if (!el) return [];
    const all = beside(el);
    const from = all.indexOf(el);
    const to = Math.max(0, Math.min(all.length - 1, from + by));
    // Nowhere to go: no element is told.
    if (to === from) return [];
    if (to > from) all[to].after(el);
    else if (to < from) all[to].before(el);
    return [node(el)];
  };
  // Where a layer let go here would stand: how many places on, and the line between the two.
  const drop = (path, x, y) => {
    const el = find(path);
    if (!el) return null;
    const all = beside(el);
    const from = all.indexOf(el);
    const boxes = all.map((c) => c.getBoundingClientRect());
    const near = boxes.find((b, i) => i !== from && b.width + b.height > 0) ?? boxes[from];
    const across = Math.abs(near.x - boxes[from].x) > Math.abs(near.y - boxes[from].y);
    const wraps = across && boxes.some((b) => b.width + b.height > 0 && (b.top >= boxes[from].bottom || b.bottom <= boxes[from].top));
    const past = (b) => across ? (wraps && y > b.bottom) || ((!wraps || y >= b.top) && x > b.x + b.width / 2) : y > b.y + b.height / 2;
    let to = 0;
    for (let i = 0; i < all.length; i++) if (i !== from && past(boxes[i])) to = (i < from ? i + 1 : i);
    const by = to - from;
    const at = boxes[to];
    return { by, line: across ? { x: by > 0 ? at.right : at.x, y: at.y, width: 0, height: at.height } : { x: at.x, y: by > 0 ? at.bottom : at.y, width: at.width, height: 0 } };
  };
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
    } else if (aftermath === "near") say({ aftermath: "outlined", n, nodes: near(e.data.path, e.data.how) });
    else if (aftermath === "reorder") say({ aftermath: "outlined", n, nodes: reorder(e.data.path, e.data.by) });
    else if (aftermath === "drop") say({ aftermath: "dropped", n, at: drop(e.data.path, e.data.x, e.data.y) });
    else if (aftermath === "stack") {
      const nodes = [];
      for (let el = document.elementFromPoint(e.data.x, e.data.y); el && el !== document.body && el !== root; el = el.parentElement) nodes.push(node(el));
      say({ aftermath: "outlined", n, nodes });
    } else if (aftermath === "pick") {
      let el = document.elementFromPoint(e.data.x, e.data.y);
      if (e.data.deep !== true) el = el?.closest("button, a, [role=button], svg, select, label") ?? el;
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
