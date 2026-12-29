import type { ComponentProps, MouseEvent } from "react";
import { createContext, createElement, useContext, useMemo } from "react";
import { defaultComponents } from "streamdown";
import type { ExtraProps, StreamdownProps } from "streamdown";
import { motionAllowed } from "@/motion/reduced";
import { REVEAL_FLASH_MS } from "@/motion/tokens";

/*
 * Footnotes, per message. Every message's footnote ids get their own prefix
 * (`am-<scopeId>-fn-1`), so two turns with `[^1]` never collide. Streamdown's link safety renders
 * every link as a button with no href (spike S2), footnote refs included, so an in-page href
 * (`#am-…`; the sanitizer clobbers it to `#user-content-am-…`, matching the clobbered id) is
 * drawn here as a real anchor whose click never navigates (phase 1's navigation lock): it
 * scrolls to the target inside the same message (`[data-md-root]`) and flashes it with T4's
 * `.am-flash`. mdast-util-to-hast hard-codes the sr-only label id (`footnote-label`, which comes
 * out as `user-content-footnote-label`), so the heading and each ref's `aria-describedby` are
 * rewritten to the message's own label id (no duplicate ids across messages).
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

/** The label id remark-rehype + the sanitizer produce in every message. */
const SHARED_LABEL_ID = `${SANITIZE_PREFIX}footnote-label`;

/** This message's footnote label id (undefined when it has no footnotes). */
export const FootnoteLabelContext = createContext<string | undefined>(undefined);

/** `[^…]` anywhere: only then does a message need its own prefix (and its own processor). */
const FOOTNOTE_MARK = "[^";

interface FootnoteScope {
  remarkRehypeOptions: RemarkRehypeOptions;
  labelId: string | undefined;
}

const NO_FOOTNOTES: FootnoteScope = { remarkRehypeOptions: undefined, labelId: undefined };

/**
 * Streamdown `remarkRehypeOptions` for one message: its own clobber prefix when it has
 * footnotes, `undefined` otherwise (so footnote-free messages share one cached processor); and
 * the message's own label id. Memoised per scope.
 */
export const useFootnoteScope = (scopeId: string, text: string): FootnoteScope => {
  const hasFootnotes = text.includes(FOOTNOTE_MARK);
  return useMemo(() => {
    if (!hasFootnotes) return NO_FOOTNOTES;
    const prefix = `${SCOPE_PREFIX}${scopeId}-`;
    return { remarkRehypeOptions: { clobberPrefix: prefix }, labelId: `${SANITIZE_PREFIX}${prefix}footnote-label` };
  }, [scopeId, hasFootnotes]);
};

/**
 * Told, right before an in-page jump scrolls, that the reader is about to move on their own.
 * Supplied by whoever hosts the message (the conversation lets go of its bottom pin); a message
 * outside a conversation has none. Inverts the old markdown -> chat import (T6 review M6).
 */
import { PageThereContext, ReaderJumpContext, sourceKey, SourceNumbersContext } from "./contexts";

export { ReaderJumpContext };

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

const onInPageClick = (event: MouseEvent<HTMLAnchorElement>, announce: ((from: Element) => void) | null): void => {
  event.preventDefault();
  const href = event.currentTarget.getAttribute("href") ?? "";
  const target = findTarget(event.currentTarget, decodeURIComponent(href.slice(1)));
  if (target === null) return;
  // A message in a conversation that follows the bottom: the turn list lets go of it first.
  announce?.(event.currentTarget);
  target.scrollIntoView({ block: "center", behavior: motionAllowed() ? "smooth" : "auto" });
  flash(target);
};

type AnchorProps = ComponentProps<"a"> & ExtraProps;

const DefaultAnchor = defaultComponents.a as (props: AnchorProps) => ReturnType<typeof createElement> | null;

/** True inside a link's text: inline code there stays plain (no button inside an `<a>`). */
export const InsideLinkContext = createContext(false);

/** Streamdown `components.a`: in-page footnote links stay in the message; every other link is Streamdown's. */
export function MarkdownLink(props: AnchorProps) {
  const labelId = useContext(FootnoteLabelContext);
  const announce = useContext(ReaderJumpContext);
  // rehype-harden marks every link `target="_blank"`; an in-page jump must never open a window.
  const { href, node: _node, children, className: _className, target: _target, rel: _rel, ...rest } = props;
  const cited = useContext(SourceNumbersContext)?.get(href === undefined ? "" : sourceKey(href));
  const there = useContext(PageThereContext);
  if (!isInPage(href)) {
    const open = href === undefined ? null : (there?.(href) ?? null);
    const usual =
      open === null ? (
        createElement(DefaultAnchor, props)
      ) : (
        <button type="button" data-testid="link-there" className="wrap-anywhere appearance-none text-start font-medium text-primary underline" onClick={open}>
          {children}
        </button>
      );
    const link = <InsideLinkContext.Provider value>{usual}</InsideLinkContext.Provider>;
    // A source on that machine: its number would open this Mac's own port.
    if (cited === undefined || open !== null) return link;
    const number = (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        data-testid="source-number"
        aria-label={`Source ${cited}`}
        className="mx-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-s3-fill px-1 align-baseline text-ui-xs leading-none text-text-muted no-underline tabular-nums hover:text-text"
      >
        {cited}
      </a>
    );
    // A link that is only a number or its own address says nothing the source's number does not.
    const words = typeof children === "string" ? children : Array.isArray(children) && children.length === 1 && typeof children[0] === "string" ? children[0] : null;
    return words !== null && (/^\[?\d+\]?$/.test(words.trim()) || /^https?:\/\//.test(words)) ? number : <>{link}{number}</>;
  }
  // A ref points at `…-fn-<label>`; a backref at `…-fnref-<label>`.
  const isRef = "data-footnote-ref" in rest || href.includes(FN_TARGET_MARK);
  return (
    <a
      {...rest}
      aria-describedby={
        rest["aria-describedby"] === SHARED_LABEL_ID && labelId !== undefined ? labelId : rest["aria-describedby"]
      }
      href={href}
      data-testid={isRef ? "md-footnote-ref" : undefined}
      className="font-medium text-link no-underline hover:underline"
      onClick={(event) => onInPageClick(event, announce)}
    >
      <InsideLinkContext.Provider value>{children}</InsideLinkContext.Provider>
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

type HeadingProps = ComponentProps<"h2"> & ExtraProps;

const DefaultHeading2 = defaultComponents.h2 as (props: HeadingProps) => ReturnType<typeof createElement> | null;

/** Streamdown `components.h2`: the footnotes' sr-only label takes this message's own id. */
export function MarkdownHeading2(props: HeadingProps) {
  const labelId = useContext(FootnoteLabelContext);
  if (props.id !== SHARED_LABEL_ID || labelId === undefined) return createElement(DefaultHeading2, props);
  return createElement(DefaultHeading2, { ...props, id: labelId });
}
