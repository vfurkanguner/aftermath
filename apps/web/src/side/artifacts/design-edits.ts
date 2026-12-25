import { type Artifact, DESIGN_APART, type DesignEdit, type GrantedDesign, type GrantedScreen } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { artifactPublished } from "@/data/artifacts";
import { call } from "@/data/connection";
import { isRemoteWindow, localCall } from "@/remote/remote-config";
import { Effect } from "effect";

/*
 * The owner's own changes on a design's canvas, one after the other, and the way back. A change is
 * undone by the change that sets the old values; what was removed comes back with the version from
 * before it (a removal always makes a version of its own, `service.ts`).
 */

type Step = { readonly edits: readonly DesignEdit[] } | { readonly version: number; /** How often others had changed it by then. */ readonly others: number };

/** The changes that set back what `edits` change in `design`; null when only the version before has it, or who asks must say (styles). */
export const backFrom = (design: Pick<GrantedDesign, "screens" | "tweaks" | "pages" | "guides" | "grid">, edits: readonly DesignEdit[]): DesignEdit[] | null => {
  const back: DesignEdit[] = [];
  const was = (s: GrantedScreen, keys: Partial<GrantedScreen>): DesignEdit => ({ do: "screen", screen: s.id, ...Object.fromEntries(Object.keys(keys).map((k) => [k, k === "hidden" || k === "locked" ? s[k] === true : k === "group" ? (s.group ?? "") : s[k as keyof GrantedScreen]])) });
  for (const e of edits) {
    if (e.do === "screen") {
      const s = design.screens.find((one) => one.id === e.screen);
      if (s === undefined) return null;
      const { do: _, screen: __, page, ...rest } = e;
      // Another page moves it too: its place there and here.
      const first = design.pages[0]?.id;
      back.unshift({ ...was(s, { ...rest, ...(page === undefined ? {} : { x: 0, y: 0 }) }), ...(page === undefined || first === undefined ? {} : { page: s.page ?? first }) } as DesignEdit);
    } else if (e.do === "arrange") back.unshift(...design.screens.filter((s) => s.locked !== true).map((s) => was(s, { x: 0, y: 0 })));
    else if (e.do === "set-tweak") {
      const t = design.tweaks.find((one) => one.id === e.tweak);
      if (t === undefined) return null;
      back.unshift({ do: "set-tweak", tweak: t.id, value: t.value });
    } else if (e.do === "words") back.unshift({ ...e, from: e.to, to: e.from });
    else if (e.do === "guide" || e.do === "remove-guide") {
      const g = design.guides.find((one) => one.id === e.guide);
      if (g === undefined && e.do === "remove-guide") return null;
      back.unshift(g === undefined ? { do: "remove-guide", guide: e.guide } : { do: "guide", guide: g.id, page: g.page, axis: g.axis, at: g.at });
    } else if (e.do === "grid") back.unshift({ do: "grid", grid: design.grid ?? null });
    else if (e.do === "page" && e.page !== undefined) {
      const p = design.pages.find((one) => one.id === e.page);
      if (p === undefined) return null;
      back.unshift({ do: "page", page: p.id, name: p.name });
    } else return null;
  }
  return back;
};

const patched = <T extends object>(all: readonly T[], is: (t: T) => boolean, with_: Partial<T>): T[] => all.map((t) => (is(t) ? { ...t, ...with_ } : t));
/** The design as it will be, for what the canvas can tell by itself; the rest shows once it is stored. */
export const ahead = (design: GrantedDesign, edits: readonly DesignEdit[]): GrantedDesign =>
  edits.reduce((d, e): GrantedDesign => {
    if (e.do === "set-tweak") return { ...d, tweaks: patched(d.tweaks, (t) => t.id === e.tweak, { value: e.value }) };
    if (e.do === "page" && e.page !== undefined) return { ...d, pages: patched(d.pages, (p) => p.id === e.page, { name: e.name }) };
    if (e.do === "remove-guide") return { ...d, guides: d.guides.filter((g) => g.id !== e.guide) };
    if (e.do === "guide") {
      const guide = { id: e.guide, page: e.page, axis: e.axis, at: Math.round(e.at) };
      return { ...d, guides: d.guides.some((g) => g.id === e.guide) ? patched(d.guides, (g) => g.id === e.guide, guide) : [...d.guides, guide] };
    }
    if (e.do === "grid") {
      const { grid: _, ...rest } = d;
      return e.grid === null ? rest : { ...rest, grid: e.grid };
    }
    if (e.do !== "screen" || e.page !== undefined) return d;
    const { do: _, screen, page: __, ...rest } = e;
    return { ...d, screens: patched(d.screens, (s) => s.id === screen, rest) };
  }, design);

export interface DesignState {
  /** Null while it loads. */
  readonly design: GrantedDesign | null;
  readonly failed: boolean;
}
export interface DesignEdits {
  /** Shows at once; whether it was stored. `back`: what sets the old values back, where the design cannot tell (an element's styles). */
  readonly edit: (edits: readonly DesignEdit[], back?: readonly DesignEdit[]) => Promise<boolean>;
  readonly undo: () => void;
  readonly redo: () => void;
}

const OTHERS = "Someone else changed the design after that. To go back, pick a version from before it in the versions menu.";
const FAILED = "Couldn't change the design. An agent may have changed it meanwhile.";
const NO_OTHERS = (): number => 0;
const apart = (edits: readonly DesignEdit[]): boolean => edits.some((e) => DESIGN_APART.has(e.do));

/** A host's design in this window: its new screens read from there and shown by this Mac, each by `id@rev`. */
const screensHere = async (id: string, version: number, screens: readonly GrantedScreen[]): Promise<Map<string, string>> => {
  const pages = await Promise.all(
    screens.map(async (s) => {
      const r = await call((c) => c.ReadDesignScreen({ id, version, screen: s.id }));
      return r.ok ? [{ key: `${s.id}@${s.rev}`, html: r.value.html }] : [];
    }),
  );
  const read = pages.flat();
  if (read.length === 0) return new Map();
  const granted = await localCall((c) => Effect.forEach(read, ({ key, html }) => c.GrantDesignScreen({ html }).pipe(Effect.map(({ url }) => [key, url] as const))));
  return new Map(granted.ok ? granted.value : []);
};

/**
 * One version of a design, read again as an agent draws (`updatedMs`), and the owner's changes to
 * it. A screen keeps its frame's URL while its drawing stays the same, so drawing one never reloads
 * the others. While a change is on its way nothing read before it is shown.
 */
export const useDesign = (artifact: Artifact | undefined, version: number | undefined, attempt: number, others: () => number = NO_OTHERS): DesignState & DesignEdits => {
  const [state, setState] = useState<DesignState>({ design: null, failed: false });
  const now = useRef({ artifact, design: state.design });
  now.current.artifact = artifact;
  const show = useCallback((next: DesignState): void => {
    now.current.design = next.design;
    setState(next);
  }, []);
  const urls = useRef(new Map<string, string>());
  const [, setSettled] = useState(0);
  const waiting = useRef(0);
  const settled = useRef(0);
  const id = artifact?.kind === "design" ? artifact.id : undefined;
  const updatedMs = artifact?.updatedMs;
  const lastAttempt = useRef(attempt);
  const settledNow = settled.current;
  useEffect(() => {
    if (id === undefined || version === undefined) return;
    if (lastAttempt.current !== attempt) {
      lastAttempt.current = attempt;
      urls.current.clear();
    }
    let stale = false;
    void call((c) => c.GetDesign({ id, version })).then(async (r) => {
      if (stale || waiting.current > 0) return;
      if (!r.ok) return show({ design: null, failed: true });
      const kept = urls.current;
      if (isRemoteWindow()) {
        const missing = r.value.screens.filter((s) => s.rev !== null && !kept.has(`${s.id}@${s.rev}`));
        const here = missing.length === 0 ? null : await screensHere(id, version, missing);
        if (stale || waiting.current > 0) return;
        for (const [key, url] of here ?? []) kept.set(key, url);
      }
      const next = new Map<string, string>();
      const screens = r.value.screens.map((s) => {
        const key = `${s.id}@${s.rev}`;
        const url = s.rev === null ? null : (kept.get(key) ?? s.url);
        if (url === null) return s;
        next.set(key, url);
        return { ...s, url };
      });
      urls.current = next;
      show({ design: { ...r.value, screens }, failed: false });
    });
    return () => {
      stale = true;
    };
  }, [id, version, updatedMs, attempt, settledNow, show]);

  type Done = { readonly back: Step; readonly again: readonly DesignEdit[] };
  const undone = useRef<Done[]>([]);
  const done = useRef<Done[]>([]);
  const line = useRef<Promise<unknown>>(Promise.resolve());

  /** Stores in turn; the design is read again once the last one is in. */
  const store = useCallback(async (run: (id: string) => Promise<{ readonly ok: boolean }>): Promise<boolean> => {
    const target = now.current.artifact?.id;
    if (target === undefined) return false;
    waiting.current++;
    const mine = line.current.then(() => run(target));
    line.current = mine.catch(() => undefined);
    const ok = await mine.then((r) => r.ok, () => false);
    waiting.current--;
    if (!ok) pushNoticeToast(FAILED);
    if (waiting.current === 0) {
      settled.current++;
      await artifactPublished(target);
      setSettled((n) => n + 1);
    }
    return ok;
  }, []);
  const change = useCallback(
    (edits: readonly DesignEdit[], given?: readonly DesignEdit[]): { readonly stored: Promise<boolean>; readonly back: Step | null } => {
      const { artifact: a, design } = now.current;
      if (a === undefined || design === null || edits.length === 0) return { stored: Promise.resolve(false), back: null };
      const old = apart(edits) ? null : (given ?? backFrom(design, edits));
      // The screen's frame shows the styles already: undone at once, the drawing is the old one and its frame is not.
      for (const e of edits) if (e.do === "style") for (const key of urls.current.keys()) if (key.startsWith(`${e.screen}@`)) urls.current.delete(key);
      show({ design: ahead(design, edits), failed: false });
      const back = old !== null ? { edits: old } : apart(edits) ? { version: a.version, others: others() } : null;
      return { stored: store((target) => call((c) => c.EditDesign({ id: target, edits: [...edits] }))), back };
    },
    [show, store, others],
  );
  const edit = useCallback(
    async (edits: readonly DesignEdit[], given?: readonly DesignEdit[]): Promise<boolean> => {
      const { stored, back } = change(edits, given);
      undone.current = [];
      const step = back === null ? null : { back, again: edits };
      if (step !== null) done.current.push(step);
      const ok = await stored;
      if (!ok && step !== null) done.current = done.current.filter((s) => s !== step);
      return ok;
    },
    [change],
  );
  const undo = useCallback((): void => {
    const last = done.current.pop();
    if (last === undefined) return;
    const { back } = last;
    if ("version" in back && back.others !== others()) return pushNoticeToast(OTHERS);
    undone.current.push(last);
    if ("version" in back) void store((target) => call((c) => c.RestoreArtifact({ id: target, version: back.version })));
    else void change(back.edits);
  }, [change, store, others]);
  const redo = useCallback((): void => {
    const last = undone.current.pop();
    if (last === undefined) return;
    const { again } = last;
    const { back } = change(again, "edits" in last.back ? last.back.edits : undefined);
    if (back !== null) done.current.push({ back, again });
  }, [change]);
  return { ...state, edit, undo, redo };
};
