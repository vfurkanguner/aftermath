import { expect, test } from "vite-plus/test";
import { declarations, elementHtml, grouped, movedElement, plainFragment, plainStyle, replaced, reworded, styled, ungrouped, withCopy, withoutElement, withPart } from "./screen-html.js";

const PAGE = `<!doctype html>
<html><head><title>Pay</title><style>.a{color:red}</style></head>
<body>
  <main>
    <div class="a">One</div>
    <div style="color: red; background: url(&quot;data:a;b&quot;)">Two <b>bold</b></div>
    <ul><li>x<li id="last">Pay &amp; go</ul>
    <img src="a.png" alt="Pay">
  </main>
  <script>const pay = "Pay"</script>
</body></html>`;

test("an element is found by its path as the browser has it, and only it is written over", () => {
  expect(elementHtml(PAGE, "main > div:nth-of-type(1)")).toBe('<div class="a">One</div>');
  expect(elementHtml(PAGE, "#last")).toBe('<li id="last">Pay &amp; go');
  expect(elementHtml(PAGE, "main > ul > li:nth-of-type(1)")).toBe("<li>x");
  for (const none of ["", "main > div", "main > p", "#nope", "main > #last", "main div", "body > main"]) expect(elementHtml(PAGE, none), none).toBeNull();
  expect(styled(PAGE, "main > div:nth-of-type(1)", { "font-size": "18px", color: "#fff" })).toBe(PAGE.replace('<div class="a">', '<div style="font-size: 18px; color: #fff" class="a">'));
  // What it had stays, a quote in it included; an empty value takes one off.
  expect(styled(PAGE, "main > div:nth-of-type(2)", { color: "", "font-family": '"Inter"' })).toContain('<div style="background: url(&quot;data:a;b&quot;); font-family: &quot;Inter&quot;">Two');
  expect(styled(styled(PAGE, "main > img", { width: "10px" })!, "main > img", { width: "" })).toBe(PAGE);
  expect(withoutElement(PAGE, "main > div:nth-of-type(1)")).toBe(PAGE.replace('<div class="a">One</div>', ""));
  expect(withCopy(PAGE, "#last")).toContain('<li id="last">Pay &amp; go<li id="last">Pay &amp; go</ul>');
});

test("an element moves among its siblings, at most to either end", () => {
  const list = "<ul><li>1</li> <li>2</li> <li id=x>3</li></ul><script>1</script>";
  expect(movedElement(list, "ul > li:nth-of-type(1)", 1)).toBe("<ul> <li>2</li><li>1</li> <li id=x>3</li></ul><script>1</script>");
  expect(movedElement(list, "#x", -99)).toBe("<ul><li id=x>3</li><li>1</li> <li>2</li> </ul><script>1</script>");
  expect(movedElement(list, "ul", 5)).toBe(list);
  expect(movedElement(list, "ul > p", 1)).toBeNull();
});

test("pasted HTML brings nothing that runs, and stands where it is put", () => {
  expect(plainFragment(`<p onclick="a()" class="b">Hi<script>x</script></p><iframe src=x></iframe><a href=" javascript:a()">l</a>`)).toBe(`<p  class="b">Hi</p><a >l</a>`);
  expect(withPart("<main><p>1</p></main>", "<b>2</b>", "main > p")).toBe("<main><p>1</p><b>2</b></main>");
  expect(withPart("<main><p>1</p></main><script>1</script>", "<b>2</b>", undefined)).toBe("<main><p>1</p><b>2</b></main><script>1</script>");
  expect(withPart("<body><p>1</p><p>2</p></body>", "<b>3</b>", undefined)).toBe("<body><p>1</p><p>2</p><b>3</b></body>");
  expect(withPart("<p>1</p>", "<b>2</b>", "main")).toBeNull();
});

test("words are replaced where one reads them, not in code, a title or an attribute", () => {
  expect(replaced(PAGE, "pay", "Buy <now>", false)).toEqual({ count: 1, around: "Pay & go", html: PAGE.replace("Pay &amp; go", "Buy &lt;now&gt; &amp; go") });
  expect(replaced(PAGE, "pay", "x", true).count).toBe(0);
  expect(replaced(PAGE, "Pay & go", "x", true).count).toBe(1);
  expect(replaced("<p>a  b a\nb</p>", "a b", "$&", true)).toEqual({ count: 2, around: "a b a b", html: "<p>$&amp; $&amp;</p>" });
  expect(replaced(PAGE, " ", "x", false).count).toBe(0);
});

test("styles are properties and values that stay inside a style", () => {
  expect([...declarations("COLOR: red;; --X: a:b ; background:url('a;b') ;bad")]).toEqual([["color", "red"], ["--X", "a:b"], ["background", "url('a;b')"]]);
  const good: Record<string, string>[] = [{ color: "red" }, { "--x": "calc(1px + (2 * 3px))" }, { "-webkit-line-clamp": "2" }, { "font-family": '"A (b", serif' }, { color: "" }];
  for (const set of good) expect(plainStyle(set), JSON.stringify(set)).toBe(true);
  const bad: Record<string, string>[] = [{ color: "red; x: y" }, { color: "</style>" }, { "co lor": "red" }, { color: "url(" }, { color: ")" }, { color: '"a' }, { "": "x" }];
  for (const set of bad) expect(plainStyle(set), JSON.stringify(set)).toBe(false);
});

test("an id that several have is the first's, as a browser has it: a copy stands after its own", () => {
  const page = withCopy("<main><h1 id=a>1</h1><p>2</p></main>", "#a")!;
  expect(styled(withCopy(page, "main > p")!, "main > p:nth-of-type(1)", { color: "red" })).toBe('<main><h1 id=a>1</h1><h1 id=a>1</h1><p style="color: red">2</p><p>2</p></main>');
  expect(withoutElement(page, "#a")).toBe("<main><h1 id=a>1</h1><p>2</p></main>");
});

test("siblings go in one element where the first stands, and come out of it as they were", () => {
  const page = "<main><h1>A</h1> and <p>B</p><i>C</i> <b id=d>D</b></main>";
  expect(grouped(page, ["main > p", "main > h1"], {})).toBe("<main><div><h1>A</h1> and <p>B</p></div><i>C</i> <b id=d>D</b></main>");
  const apart = grouped(page, ["main > h1", "#d"], { display: "flex", "font-family": '"Inter"' })!;
  expect(apart).toBe('<main><div style="display: flex; font-family: &quot;Inter&quot;"><h1>A</h1><b id=d>D</b></div> and <p>B</p><i>C</i> </main>');
  expect(ungrouped(apart, "main > div")).toBe("<main><h1>A</h1><b id=d>D</b> and <p>B</p><i>C</i> </main>");
  // A paragraph would end where a div begins.
  expect(grouped("<p><b>1</b><i>2</i></p>", ["p > b", "p > i"], {})).toBe("<p><span><b>1</b><i>2</i></span></p>");
  expect(grouped(page, ["main", "main > h1"], {})).toBeNull();
  expect(grouped(page, ["main > h1", "main > h1"], {})).toBeNull();
  expect(grouped("<ul><li>1</li><li>2</li></ul>", ["ul > li:nth-of-type(1)", "ul > li:nth-of-type(2)"], {})).toBeNull();
  expect(grouped(page, [], {})).toBeNull();
  expect(ungrouped(page, "main > h1")).toBeNull();
  expect(ungrouped("<table><tr><td><b>1</b></td></tr></table>", "table > tbody > tr > td")).toBeNull();
});

test("words change in their own element only, however they are written there", () => {
  const page = "<title>Tom's</title><h1> Tom&#39;s </h1><p>10&nbsp;km <b>a</b></p><i>x<b>x</b></i><pre>\none\ntwo</pre>";
  expect(reworded(page, "h1", "Tom's", "Ann <3")).toBe(page.replace("Tom&#39;s", "Ann &lt;3"));
  expect(reworded(page, "p", "10\u00a0km", "5 km")).toBe(page.replace("10&nbsp;km", "5 km"));
  expect(reworded(page, "pre", "one\ntwo", "one\n2")).toBe(page.replace("two", "2"));
  for (const [path, words] of [["h1", "10 km"], ["i", "x"], ["h1", ""], ["h2", "Tom's"]] as const) expect(reworded(page, path, words, "y")).toBeNull();
});
