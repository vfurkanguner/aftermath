/*
 * Scripts run in a page that is being drawn (`page-draw.ts`): the box of one element, and the page as an
 * SVG whose shapes and words a drawing tool can edit. The SVG is written from what the browser laid
 * out: backgrounds, borders, corners, shadows, gradients, pictures and every line of text where it
 * stands. What SVG has no word for (a blur behind, a mask, a video) is left out.
 */

/** By the path the canvas knows it by, from the body down (`design-picker.ts`). */
const FIND = `const find = (path) => path.split(" > ").reduce((at, step) => {
  if (!at) return null;
  if (step.startsWith("#")) return document.getElementById(step.slice(1));
  return [...at.children].find((c) => c.matches(step)) ?? null;
}, document.body);`;

export const boxScript = (selector: string): string => `(() => { ${FIND}
  const el = find(${JSON.stringify(selector)});
  if (!el) return null;
  const b = el.getBoundingClientRect();
  return { x: b.x + scrollX, y: b.y + scrollY, width: b.width, height: b.height };
})()`;

export const svgScript = (box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }, selector: string | null, clear = false): string => `(async () => { ${FIND}
  const box = ${JSON.stringify(box)};
  const r = (n) => Math.round(n * 100) / 100;
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]/g, "");
  const defs = [];
  let names = 0;
  const define = (make) => { const id = "d" + ++names; defs.push(make(id)); return "url(#" + id + ")"; };
  // Any CSS colour, as SVG 1.1 tools read it.
  const ink = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const color = (css) => {
    if (!css || css === "transparent" || css === "none") return null;
    ink.clearRect(0, 0, 1, 1); ink.fillStyle = "#000"; ink.fillStyle = css; ink.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = ink.getImageData(0, 0, 1, 1).data;
    return alpha === 0 ? null : { hex: "#" + [red, green, blue].map((n) => n.toString(16).padStart(2, "0")).join(""), alpha: r(alpha / 255) };
  };
  const paint = (name, c) => c === null ? name + '="none"' : name + '="' + c.hex + '"' + (c.alpha < 1 ? " " + name + '-opacity="' + c.alpha + '"' : "");
  // Splits on commas that stand outside brackets.
  const parts = (text) => { const out = []; let depth = 0, from = 0; for (let i = 0; i < text.length; i++) { const c = text[i]; if (c === "(") depth++; else if (c === ")") depth--; else if (c === "," && depth === 0) { out.push(text.slice(from, i).trim()); from = i + 1; } } out.push(text.slice(from).trim()); return out; };
  const rounded = (x, y, w, h, radii) => {
    const k = Math.min(1, ...[[0, 1, w], [1, 2, h], [2, 3, w], [3, 0, h]].map(([a, b, side]) => radii[a] + radii[b] > 0 ? side / (radii[a] + radii[b]) : 1));
    const [a, b, c, d] = radii.map((n) => Math.max(0, n * k));
    const arc = (n, dx, dy) => n > 0 ? "a" + r(n) + " " + r(n) + " 0 0 1 " + r(dx) + " " + r(dy) : "";
    return "M" + r(x + a) + " " + r(y) + "h" + r(w - a - b) + arc(b, b, b) + "v" + r(h - b - c) + arc(c, -c, c) + "h" + r(-(w - c - d)) + arc(d, -d, -d) + "v" + r(-(h - d - a)) + arc(a, a, -a) + "z";
  };
  const gradient = (css, x, y, w, h) => {
    const m = /^(linear|radial)-gradient\\((.*)\\)$/s.exec(css);
    if (!m) return null;
    const args = parts(m[2]);
    let angle = 180;
    const first = args[0];
    const turned = /^(-?[\\d.]+)deg$/.exec(first);
    if (turned) { angle = Number(turned[1]); args.shift(); }
    else if (/^to /.test(first)) {
      const [up, left] = [/top/.test(first) ? 1 : /bottom/.test(first) ? -1 : 0, /left/.test(first) ? -1 : /right/.test(first) ? 1 : 0];
      angle = up !== 0 && left !== 0 ? (Math.atan2(left * h, up * w) * 180) / Math.PI : up === 1 ? 0 : up === -1 ? 180 : left === 1 ? 90 : 270;
      args.shift();
    } else if (color(first.replace(/\\s+-?[\\d.]+(%|px)/g, "")) === null && !/rgba?\\(|#/.test(first)) args.shift();
    const a = (angle * Math.PI) / 180;
    const long = m[1] === "linear" ? Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a)) : Math.hypot(w, h) / 2;
    const stops = args.map((s) => { const at = /\\s(-?[\\d.]+)(%|px)(?:\\s+-?[\\d.]+(?:%|px))?$/.exec(s); return { c: color(at ? s.slice(0, at.index) : s) ?? { hex: "#000000", alpha: 0 }, at: at ? (at[2] === "%" ? Number(at[1]) / 100 : Number(at[1]) / long) : null }; });
    if (stops.length === 0) return null;
    if (stops[0].at === null) stops[0].at = 0;
    if (stops.at(-1).at === null) stops.at(-1).at = 1;
    for (let i = 1; i < stops.length; i++) if (stops[i].at === null) { let to = i; while (stops[to].at === null) to++; const step = (stops[to].at - stops[i - 1].at) / (to - i + 1); for (let j = i; j < to; j++) stops[j].at = stops[j - 1].at + step; }
    const body = stops.map((s) => '<stop offset="' + r(s.at) + '" stop-color="' + s.c.hex + '"' + (s.c.alpha < 1 ? ' stop-opacity="' + s.c.alpha + '"' : "") + "/>").join("");
    const cx = x + w / 2, cy = y + h / 2, dx = (Math.sin(a) * long) / 2, dy = (-Math.cos(a) * long) / 2;
    return define((id) => m[1] === "linear"
      ? '<linearGradient id="' + id + '" gradientUnits="userSpaceOnUse" x1="' + r(cx - dx) + '" y1="' + r(cy - dy) + '" x2="' + r(cx + dx) + '" y2="' + r(cy + dy) + '">' + body + "</linearGradient>"
      : '<radialGradient id="' + id + '" gradientUnits="userSpaceOnUse" cx="' + r(cx) + '" cy="' + r(cy) + '" r="' + r(long) + '">' + body + "</radialGradient>");
  };
  const shadow = (css) => {
    const drops = parts(css).filter((s) => s !== "none" && !/inset/.test(s)).map((s) => { const n = s.replace(/(rgba?|hsla?|color|oklch|oklab|lab|lch)\\([^)]*\\)|#[0-9a-f]+/gi, "").match(/-?[\\d.]+px/g)?.map(parseFloat) ?? []; const c = color(s.replace(/\\s-?[\\d.]+px/g, "").trim()); return c === null || n.length < 3 ? null : { x: n[0], y: n[1], blur: n[2], c }; }).filter(Boolean);
    if (drops.length === 0) return "";
    return ' filter="' + define((id) => '<filter id="' + id + '" x="-50%" y="-50%" width="200%" height="200%">' + drops.map((d, i) => '<feDropShadow in="SourceGraphic" dx="' + r(d.x) + '" dy="' + r(d.y) + '" stdDeviation="' + r(d.blur / 2) + '" flood-color="' + d.c.hex + '" flood-opacity="' + d.c.alpha + '" result="s' + i + '"/>').join("") + "<feMerge>" + drops.map((_, i) => '<feMergeNode in="s' + i + '"/>').join("") + "</feMerge></filter>") + '"';
  };
  const dataOf = async (src) => {
    if (src.startsWith("data:")) return src;
    try {
      const blob = await (await fetch(src)).blob();
      return await new Promise((done) => { const f = new FileReader(); f.onload = () => done(f.result); f.onerror = () => done(null); f.readAsDataURL(blob); });
    } catch { return null; }
  };
  const picture = async (src, x, y, w, h, fit) => {
    const data = await dataOf(src);
    if (data === null) return "";
    const keep = fit === "cover" ? "xMidYMid slice" : fit === "contain" || fit === "scale-down" ? "xMidYMid meet" : "none";
    return '<image x="' + r(x) + '" y="' + r(y) + '" width="' + r(w) + '" height="' + r(h) + '" preserveAspectRatio="' + keep + '" href="' + esc(data) + '"/>';
  };
  // An inline SVG with the styles it had from the page's CSS written on it.
  const inline = (el, b) => {
    const copy = el.cloneNode(true);
    const from = [el, ...el.querySelectorAll("*")];
    const to = [copy, ...copy.querySelectorAll("*")];
    from.forEach((f, i) => { const s = getComputedStyle(f); for (const p of ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "opacity", "fill-opacity", "stroke-opacity", "fill-rule"]) to[i].setAttribute(p, s.getPropertyValue(p)); to[i].removeAttribute("class"); to[i].removeAttribute("style"); });
    for (const bad of copy.querySelectorAll("script, foreignObject")) bad.remove();
    copy.setAttribute("x", r(b.x)); copy.setAttribute("y", r(b.y)); copy.setAttribute("width", r(b.width)); copy.setAttribute("height", r(b.height));
    return new XMLSerializer().serializeToString(copy);
  };
  const write = (text, x, y, width, s) => {
    const c = color(s.webkitTextFillColor || s.color);
    if (c === null || text.trim() === "") return "";
    const size = parseFloat(s.fontSize);
    ink.font = s.fontStyle + " " + s.fontWeight + " " + size + "px " + s.fontFamily;
    const m = ink.measureText("Hg");
    // The glyph box's own middle is the line's: the baseline is the ascent below its top.
    const base = y + m.fontBoundingBoxAscent;
    const lines = s.textDecorationLine === "none" ? "" : ' text-decoration="' + esc(s.textDecorationLine) + '"';
    return '<text x="' + r(x) + '" y="' + r(base) + '" font-family="' + esc(s.fontFamily) + '" font-size="' + r(size) + '" font-weight="' + esc(s.fontWeight) + '"' + (s.fontStyle === "normal" ? "" : ' font-style="' + esc(s.fontStyle) + '"') + (s.letterSpacing === "normal" ? "" : ' letter-spacing="' + parseFloat(s.letterSpacing) + '"') + lines + ' textLength="' + r(width) + '" ' + paint("fill", c) + ' xml:space="preserve">' + esc(text) + "</text>";
  };
  const cased = (t, s) => s.textTransform === "uppercase" ? t.toLocaleUpperCase() : s.textTransform === "lowercase" ? t.toLocaleLowerCase() : s.textTransform === "capitalize" ? t.replace(/(^|\\s)(\\S)/g, (_, a, b) => a + b.toLocaleUpperCase()) : t;
  const words = (node, s) => {
    let out = "", run = null;
    const range = document.createRange();
    const end = () => { if (run) out += write(cased(run.text.replace(/\\s+/g, " ").replace(/ $/, ""), s), run.x, run.y, run.right - run.x, s); run = null; };
    let at = 0;
    for (const ch of node.data) {
      range.setStart(node, at); range.setEnd(node, at + ch.length); at += ch.length;
      const b = range.getClientRects()[0];
      if (!b || b.width === 0) continue;
      const blank = /\\s/.test(ch);
      if (run && Math.abs(b.top + scrollY - run.y) > 2) end();
      if (!run) { if (blank) continue; run = { x: b.left + scrollX, y: b.top + scrollY, right: b.right + scrollX, text: "" }; }
      run.text += ch;
      if (!blank) run.right = b.right + scrollX;
    }
    end();
    return out;
  };
  const draw = async (el) => {
    const s = getComputedStyle(el);
    if (s.display === "none") return "";
    const b = el.getBoundingClientRect();
    const x = b.x + scrollX, y = b.y + scrollY, w = b.width, h = b.height;
    const seen = s.visibility === "visible";
    const radii = [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].map((v) => v.includes("%") ? (parseFloat(v) / 100) * Math.min(w, h) : parseFloat(v) || 0);
    let out = "";
    if (seen && w > 0 && h > 0) {
      const shape = rounded(x, y, w, h, radii);
      const back = color(s.backgroundColor);
      const cast = shadow(s.boxShadow);
      // The ground casts it; what has none casts it in its picture's stead.
      if (back !== null || cast !== "") out += '<path d="' + shape + '"' + cast + " " + paint("fill", back ?? { hex: "#ffffff", alpha: 1 }) + "/>";
      if (s.backgroundImage !== "none") for (const layer of parts(s.backgroundImage).reverse()) {
        const url = /^url\\("?(.*?)"?\\)$/s.exec(layer);
        if (url) { const clip = define((id) => '<clipPath id="' + id + '"><path d="' + shape + '"/></clipPath>'); out += '<g clip-path="' + clip + '">' + (await picture(url[1], x, y, w, h, s.backgroundSize)) + "</g>"; }
        else { const fill = gradient(layer, x, y, w, h); if (fill) out += '<path d="' + shape + '" fill="' + fill + '"/>'; }
      }
      const sides = ["Top", "Right", "Bottom", "Left"].map((n) => ({ width: s["border" + n + "Style"] === "none" ? 0 : parseFloat(s["border" + n + "Width"]), color: color(s["border" + n + "Color"]), style: s["border" + n + "Style"] }));
      if (sides.every((d) => d.width > 0 && d.width === sides[0].width && JSON.stringify(d.color) === JSON.stringify(sides[0].color))) {
        const n = sides[0].width;
        if (sides[0].color) out += '<path d="' + rounded(x + n / 2, y + n / 2, w - n, h - n, radii.map((v) => Math.max(0, v - n / 2))) + '" fill="none" ' + paint("stroke", sides[0].color) + ' stroke-width="' + n + '"' + (sides[0].style === "dashed" ? ' stroke-dasharray="' + n * 3 + '"' : "") + "/>";
      } else sides.forEach((d, i) => {
        if (d.width === 0 || d.color === null) return;
        const [bx, by, bw, bh] = i === 0 ? [x, y, w, d.width] : i === 1 ? [x + w - d.width, y, d.width, h] : i === 2 ? [x, y + h - d.width, w, d.width] : [x, y, d.width, h];
        const across = i % 2 === 0;
        if (d.style === "dashed" || d.style === "dotted") out += '<path d="M' + r(across ? bx : bx + bw / 2) + " " + r(across ? by + bh / 2 : by) + (across ? "h" + r(bw) : "v" + r(bh)) + '" ' + paint("stroke", d.color) + ' stroke-width="' + d.width + '" stroke-dasharray="' + (d.style === "dotted" ? d.width : d.width * 3) + '"/>';
        else out += '<rect x="' + r(bx) + '" y="' + r(by) + '" width="' + r(bw) + '" height="' + r(bh) + '" ' + paint("fill", d.color) + "/>";
      });
    }
    let inner = "";
    const tag = el.tagName.toLowerCase();
    if (tag === "svg") { if (seen) inner = inline(el, { x, y, width: w, height: h }); }
    else if (tag === "img") { if (seen && el.currentSrc) inner = await picture(el.currentSrc, x, y, w, h, s.objectFit); }
    else if (tag === "canvas") { if (seen) try { inner = await picture(el.toDataURL(), x, y, w, h, "fill"); } catch {} }
    else if (tag === "input" || tag === "textarea" || tag === "select") {
      const value = tag === "select" ? el.selectedOptions[0]?.text ?? "" : /^(checkbox|radio|range|color|file)$/.test(el.type) ? "" : el.type === "password" ? "•".repeat(el.value.length) : el.value || el.placeholder;
      if (seen && value) { ink.font = s.fontWeight + " " + s.fontSize + " " + s.fontFamily; const m = ink.measureText(value); const tall = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent; const left = x + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft); const room = w - (left - x) * 2; const p = el.value || tag === "select" ? s : new Proxy(s, { get: (o, k) => k === "color" || k === "webkitTextFillColor" ? getComputedStyle(el, "::placeholder").color : typeof o[k] === "function" ? o[k].bind(o) : o[k] }); inner = write(value, s.textAlign === "center" ? left + (room - m.width) / 2 : left, tag === "textarea" ? y + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop) : y + (h - tall) / 2, m.width, p); }
    } else {
      const kids = [...(el.shadowRoot ?? el).childNodes].filter((n) => n.nodeType === 3 || (n.nodeType === 1 && !/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|LINK|META|TITLE)$/.test(n.tagName)));
      // What is raised is drawn last, as the page stacks it.
      const level = (n) => { if (n.nodeType !== 1) return 0; const c = getComputedStyle(n); const z = parseInt(c.zIndex); return c.position === "static" ? 0 : Number.isNaN(z) ? 0.5 : z === 0 ? 0.5 : z; };
      for (const n of kids.map((node, i) => ({ node, i, z: level(node) })).sort((p, q) => p.z - q.z || p.i - q.i)) inner += n.node.nodeType === 3 ? (seen ? words(n.node, s) : "") : await draw(n.node);
      if (inner !== "" && (s.overflowX !== "visible" || s.overflowY !== "visible") && el !== document.body && el !== document.documentElement) inner = '<g clip-path="' + define((id) => '<clipPath id="' + id + '"><path d="' + rounded(x, y, w, h, radii) + '"/></clipPath>') + '">' + inner + "</g>";
    }
    out += inner;
    const alpha = Number(s.opacity);
    return out === "" || alpha === 1 ? out : '<g opacity="' + r(alpha) + '">' + out + "</g>";
  };
  let body = "";
  const chosen = ${selector === null ? "null" : `find(${JSON.stringify(selector)})`};
  if (chosen === null && !${clear}) {
    // The page's own ground: the root's background, or the body's, fills all of it.
    const ground = color(getComputedStyle(document.documentElement).backgroundColor) ?? color(getComputedStyle(document.body).backgroundColor) ?? { hex: "#ffffff", alpha: 1 };
    body += '<rect x="' + r(box.x) + '" y="' + r(box.y) + '" width="' + r(box.width) + '" height="' + r(box.height) + '" ' + paint("fill", ground) + "/>";
  }
  body += await draw(chosen ?? document.body);
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + r(box.width) + '" height="' + r(box.height) + '" viewBox="' + [box.x, box.y, box.width, box.height].map(r).join(" ") + '">' + (defs.length === 0 ? "" : "<defs>" + defs.join("") + "</defs>") + body + "</svg>";
})()`;
