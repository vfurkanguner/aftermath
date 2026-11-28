import type { ComponentProps, MouseEvent } from "react";
import { createElement, useMemo } from "react";
import { defaultComponents } from "streamdown";
import type { ExtraProps, StreamdownProps } from "streamdown";
import { motionAllowed } from "@/motion/reduced";
import { REVEAL_FLASH_MS } from "@/motion/tokens";

/*
 * Footnotes, per message. Every message's footnote ids get their own prefix
 * (`am-<scopeId>-fn-1`), so two turns with `[^1]` never collide. Streamdown's link safety renders
 * every link as a button with no href (spike S2), footnote refs included, so an in-page href
 * (`#am-…`; the sanitizer clobbers it to `#user-content-am-…`, matching the clobbered id) is drawn here as a real anchor whose click never navigates (phase 1's navigation
 * lock): it scrolls to the target inside the same message (`[data-md-root]`) and flashes it with
 * T4's `.am-flash`.
 */

const SCOPE_PREFIX = "am-";
/** rehype-sanitize's clobber prefix: Streamdown's sanitizer adds it to footnote ids and hrefs. */
const SANITIZE_PREFIX = "user-content-";
const IN_PAGE_PREFIXES = [`#${SCOPE_PREFIX}`, `#${SANITIZE_PREFIX}${SCOPE_PREFIX}`] as const;
const isInPage = (href: unknown): href is string =>
  typeof href === "string" && IN_PAGE_PREFIXES.some((prefix) => href.startsWith(prefix));
const FN_TARGET_MARK = "-fn-";
const FLASH_CLASS = "am-flash";
const ROOT_SELECTOR = "[data-md-root]";

type RemarkRehypeOptions = StreamdownProps["remarkRehypeOptions"];

/** `[^…]` anywhere: only then does a message need its own prefix (and its own processor). */
const FOOTNOTE_MARK = "[^";

/**
 * Streamdown `remarkRehypeOptions` for one message: its own clobber prefix when it has
 * footnotes, `undefined` otherwise (so footnote-free messages share one cached processor).
 * Memoised per scope.
 */
export const useFootnoteOptions = (scopeId: string, text: string): RemarkRehypeOptions => {
  const hasFootnotes = text.includes(FOOTNOTE_MARK);
  return useMemo(
    () => (hasFootnotes ? { clobberPrefix: `${SCOPE_PREFIX}${scopeId}-` } : undefined),
    [scopeId, hasFootnotes],
  );
};

const flashTimers = new WeakMap<Element, number>();

const flash = (target: HTMLElement): void => {
  if (!motionAllowed()) return;
  const previous = flashTimers.get(target);
  if (previous !== undefined) window.clearTimeout(previous);
  target.classList.remove(FLASH_CLASS);
  // Restart the animation when the same target is flashed again.
  void target.offsetWidth;
  target.classList.add(FLASH_CLASS);
  flashTimers.set(
    target,
    window.setTimeout(() => {
      target.classList.remove(FLASH_CLASS);
      flashTimers.delete(target);
    }, REVEAL_FLASH_MS),
  );
};

const findTarget = (from: Element, id: string): HTMLElement | null => {
  const root = from.closest(ROOT_SELECTOR);
  if (root === null) return null;
  return (
    root.querySelector<HTMLElement>(`#${CSS.escape(id)}`) ??
    root.querySelector<HTMLElement>(`#${CSS.escape(SANITIZE_PREFIX + id)}`)
  );
};

const onInPageClick = (event: MouseEvent<HTMLAnchorElement>): void => {
  event.preventDefault();
  const href = event.currentTarget.getAttribute("href") ?? "";
  const target = findTarget(event.currentTarget, decodeURIComponent(href.slice(1)));
  if (target === null) return;
  target.scrollIntoView({ block: "center", behavior: motionAllowed() ? "smooth" : "auto" });
  flash(target);
};

type AnchorProps = ComponentProps<"a"> & ExtraProps;

const DefaultAnchor = defaultComponents.a as (props: AnchorProps) => ReturnType<typeof createElement> | null;

/** Streamdown `components.a`: in-page footnote links stay in the message; every other link is Streamdown's. */
export function MarkdownLink(props: AnchorProps) {
  // rehype-harden marks every link `target="_blank"`; an in-page jump must never open a window.
  const { href, node: _node, children, className: _className, target: _target, rel: _rel, ...rest } = props;
  if (!isInPage(href)) return createElement(DefaultAnchor, props);
  // A ref points at `…-fn-<label>`; a backref at `…-fnref-<label>`.
  const isRef = "data-footnote-ref" in rest || href.includes(FN_TARGET_MARK);
  return (
    <a
      {...rest}
      href={href}
      data-testid={isRef ? "md-footnote-ref" : undefined}
      className="font-medium text-[var(--link)] no-underline hover:underline"
      onClick={onInPageClick}
    >
      {children}
    </a>
  );
}

type SectionProps = ComponentProps<"section"> & ExtraProps;

const DefaultSection = defaultComponents.section as (props: SectionProps) => ReturnType<typeof createElement> | null;

/** Streamdown `components.section`: the footnotes section carries `md-footnote`. */
export function MarkdownSection(props: SectionProps) {
  if (!("data-footnotes" in props)) return createElement(DefaultSection, props);
  return createElement(DefaultSection, { ...props, "data-testid": "md-footnote" } as SectionProps);
}
