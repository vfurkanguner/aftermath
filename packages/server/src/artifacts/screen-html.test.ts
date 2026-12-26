import { expect, test } from "vite-plus/test";
import { declarations, elementHtml, inElement, plainStyle, replaced, styled, withCopy, withoutElement } from "./screen-html.js";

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
  expect(inElement(PAGE, "main > div:nth-of-type(1)", (p) => p.replace("One", "1"))).toBe(PAGE.replace("One", "1"));
  expect(inElement(PAGE, "main > div:nth-of-type(1)", () => null)).toBeNull();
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
