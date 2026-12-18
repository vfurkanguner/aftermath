import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { Avatar, initialsOf } from "./avatar";
import { HUES, hueOf } from "./hue";
import { ILLUSTRATION_NAMES, Illustration, illustrationHue, illustrationNeutral } from "./illustration";
import { ColorDot, TintedIcon } from "./tinted-icon";

/* UI 8: the illustration set, tinted icons and avatars. */

describe("Illustration", () => {
  test("the set the card asks for, each drawn in theme tokens only", () => {
    expect(ILLUSTRATION_NAMES).toEqual([
      "welcome",
      "signIn",
      "phonePairing",
      "machines",
      "emptyBoard",
      "emptyChats",
      "noResults",
      "noChanges",
      "error",
      "allDone",
    ]);
    for (const name of ILLUSTRATION_NAMES) {
      const svg = renderToStaticMarkup(<Illustration name={name} />);
      expect(svg, name).toMatch(/^<svg /);
      expect(svg, name).toContain(`data-illustration="${name}"`);
      // Every colour is a token: no hex, rgb() or named colour in a fill or stroke.
      const colours = [...svg.matchAll(/(?:fill|stroke)="([^"]*)"/g)].map((m) => m[1]!);
      expect(colours.length, name).toBeGreaterThan(3);
      if (illustrationNeutral(name)) {
        // UI v3's neutral drawings: the theme's text (as is, or as a wash) and surfaces only.
        for (const c of colours)
          expect(c, `${name} ${c}`).toMatch(/^(?:none|var\(--(?:text|surface|surface-2)\)|color-mix\(in srgb, var\(--text\) \d+%, transparent\))$/);
        continue;
      }
      for (const c of colours) expect(c, `${name} ${c}`).toMatch(/^(?:none|var\(--(?:illo-(?:line|paper|shade)|hue-[a-z]+-(?:fg|bg))\))$/);
      // Drawn in its own hue (its tint behind, its ink in front).
      expect(svg, name).toContain(`var(--hue-${illustrationHue(name)}-bg)`);
      expect(svg, name).toContain(`var(--hue-${illustrationHue(name)}-fg)`);
      expect(HUES).toContain(illustrationHue(name));
    }
  });

  test("decorative by default; an image with a name when labelled", () => {
    const plain = renderToStaticMarkup(<Illustration name="welcome" />);
    expect(plain).toContain('aria-hidden="true"');
    expect(plain).not.toContain("role=");
    const named = renderToStaticMarkup(<Illustration name="error" label="You are offline" />);
    expect(named).toContain('role="img"');
    expect(named).toContain('aria-label="You are offline"');
    expect(named).not.toContain("aria-hidden");
  });

  test("sizes come from the scale; a hue override recolours it", () => {
    expect(renderToStaticMarkup(<Illustration name="noResults" size="sm" />)).toContain("w-24 h-18");
    expect(renderToStaticMarkup(<Illustration name="noResults" />)).toContain("w-32 h-24");
    expect(renderToStaticMarkup(<Illustration name="noResults" size="lg" />)).toContain("w-40 h-30");
    const pink = renderToStaticMarkup(<Illustration name="noResults" hue="pink" />);
    expect(pink).toContain("var(--hue-pink-bg)");
    expect(pink).not.toContain("var(--hue-blue-bg)");
  });
});

describe("TintedIcon and ColorDot", () => {
  test("an icon on its hue's tile, decorative unless labelled", () => {
    const tile = renderToStaticMarkup(<TintedIcon name="branch" hue="violet" />);
    expect(tile).toContain('data-hue="violet"');
    expect(tile).toContain("bg-hue-violet-bg");
    expect(tile).toContain("text-hue-violet");
    expect(tile).toContain('aria-hidden="true"');
    expect(tile).toContain('data-icon="branch"');
    expect(renderToStaticMarkup(<TintedIcon name="success" hue="green" size="lg" label="Done" />)).toContain('aria-label="Done"');
    expect(renderToStaticMarkup(<ColorDot hue="teal" label="Aftermath" />)).toMatch(/role="img".*bg-hue-teal/);
  });
});

describe("Avatar", () => {
  test("initials on the hue fixed by its seed", () => {
    const html = renderToStaticMarkup(<Avatar name="Grace Hopper" seed="acc-7335863e-5634" />);
    expect(html).toContain(">GH<");
    expect(html).toContain(`data-hue="${hueOf("acc-7335863e-5634")}"`);
    expect(html).toContain(`bg-hue-${hueOf("acc-7335863e-5634")}-bg`);
    // No seed: the name is the seed. A given hue wins.
    expect(renderToStaticMarkup(<Avatar name="Alan Turing" />)).toContain(`data-hue="${hueOf("Alan Turing")}"`);
    expect(renderToStaticMarkup(<Avatar name="Alan Turing" hue="pink" />)).toContain('data-hue="pink"');
  });

  test("a picture when given, sizes from the scale", () => {
    const html = renderToStaticMarkup(<Avatar name="Ada" src="avatar.png" size="lg" />);
    expect(html).toContain('<img src="avatar.png" alt=""');
    expect(html).not.toContain(">A<");
    expect(html).toContain("size-10");
    expect(renderToStaticMarkup(<Avatar name="Ada" src="" />)).toContain(">A<");
    expect(renderToStaticMarkup(<Avatar name="Ada" size="xs" />)).toContain("size-5");
  });

  test("initialsOf", () => {
    expect(initialsOf("Veyis Furkan Güner")).toBe("VG");
    expect(initialsOf("Claude (default)")).toBe("CD");
    expect(initialsOf("a.b@c")).toBe("AB");
    expect(initialsOf("")).toBe("?");
  });
});
