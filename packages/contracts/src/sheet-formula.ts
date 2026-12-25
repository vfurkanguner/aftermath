/*
 * The spreadsheet's formulas: read once, then worked out on demand, each cell once. The functions
 * are the common ones of Excel and Google Sheets, with their names and argument order. A wrong
 * formula is an error value in its cell, never a throw. Browser-safe and pure; nothing is eval'd.
 */

export type SheetError = "#DIV/0!" | "#VALUE!" | "#REF!" | "#NAME?" | "#N/A" | "#NUM!" | "#CYCLE!" | "#ERROR!";
export class CellError {
  constructor(readonly code: SheetError) {}
}
export type CellValue = number | string | boolean | null | CellError;
/** A range's values, row by row. */
type Table = ReadonlyArray<ReadonlyArray<CellValue>>;
type Arg = CellValue | Table;
const isTable = (a: Arg): a is Table => Array.isArray(a);
const err = (code: SheetError): never => {
  throw new CellError(code);
};

export const SHEET_MAX_ROWS = 20_000;
export const SHEET_MAX_COLS = 256;

/** 0 → A, 26 → AA. */
export const colName = (col: number): string => {
  let out = "";
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
};
export const colOf = (name: string): number => [...name.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
export interface CellAt {
  readonly row: number;
  readonly col: number;
}
export const refOf = (at: CellAt): string => `${colName(at.col)}${at.row + 1}`;
const REF = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/;
/** `B12` or `$B$12`, on the sheet; else null. */
export const parseRef = (text: string): CellAt | null => {
  const m = REF.exec(text.trim());
  if (m === null) return null;
  const at = { row: Number(m[2]) - 1, col: colOf(m[1]!) };
  return at.row < SHEET_MAX_ROWS && at.col < SHEET_MAX_COLS ? at : null;
};
export interface CellRange {
  readonly from: CellAt;
  readonly to: CellAt;
}
export const rangeOf = (a: CellAt, b: CellAt): CellRange => ({ from: { row: Math.min(a.row, b.row), col: Math.min(a.col, b.col) }, to: { row: Math.max(a.row, b.row), col: Math.max(a.col, b.col) } });
/** `A1:C9`, `B2`, `A:C` or `2:5`; `size`: how far whole rows and columns go. */
export const parseRange = (text: string, size: { readonly rows: number; readonly cols: number }): CellRange | null => {
  const [a = "", b, more] = text.trim().replaceAll("$", "").split(":");
  if (more !== undefined) return null;
  const start = parseRef(a);
  const end = b === undefined ? start : parseRef(b);
  if (start !== null && end !== null) return rangeOf(start, end);
  const last = b ?? a;
  if (/^[A-Za-z]{1,3}$/.test(a) && /^[A-Za-z]{1,3}$/.test(last)) {
    const [x, y] = [colOf(a), colOf(last)];
    return x < SHEET_MAX_COLS && y < SHEET_MAX_COLS ? rangeOf({ row: 0, col: x }, { row: Math.max(0, size.rows - 1), col: y }) : null;
  }
  if (/^\d{1,6}$/.test(a) && /^\d{1,6}$/.test(last) && Number(a) > 0 && Number(last) > 0) return rangeOf({ row: Number(a) - 1, col: 0 }, { row: Number(last) - 1, col: Math.max(0, size.cols - 1) });
  return null;
};

// ------------------------------------------------------------ reading

type Token = { readonly t: "num"; readonly v: number } | { readonly t: "str"; readonly v: string } | { readonly t: "ref" | "name" | "op"; readonly v: string; readonly sheet?: string; readonly at: number; readonly end: number };
type Node =
  | { readonly k: "lit"; readonly v: CellValue }
  | { readonly k: "ref"; readonly sheet: string | undefined; readonly at: CellAt }
  | { readonly k: "range"; readonly sheet: string | undefined; readonly text: string }
  | { readonly k: "call"; readonly name: string; readonly args: ReadonlyArray<Node> }
  | { readonly k: "un"; readonly op: string; readonly a: Node }
  | { readonly k: "bin"; readonly op: string; readonly a: Node; readonly b: Node };

const SHEET = /(?:'((?:[^']|'')+)'|([A-Za-z_][\w.]*))!/y;
const RANGE = /\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?(?![\w(.])|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}(?![\w(.])|\$?\d{1,7}:\$?\d{1,7}(?![\w(.])/y;
const NUM = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const NAME = /[A-Za-z_][\w.]*/y;
const STR = /"((?:[^"]|"")*)"/y;
const OP = /<>|<=|>=|[-+*/^&=<>(),;%]/y;

const tokens = (src: string): Token[] => {
  const out: Token[] = [];
  let i = 0;
  const take = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (m !== null) i = re.lastIndex;
    return m;
  };
  while (i < src.length) {
    if (/\s/.test(src[i]!)) {
      i++;
      continue;
    }
    const at = i;
    const sheet = take(SHEET);
    const range = take(RANGE);
    if (range !== null) {
      out.push({ t: "ref", v: range[0], at, end: i, ...(sheet === null ? {} : { sheet: (sheet[1]?.replaceAll("''", "'") ?? sheet[2])! }) });
      continue;
    }
    if (sheet !== null) err("#REF!");
    const str = take(STR);
    if (str !== null) {
      out.push({ t: "str", v: str[1]!.replaceAll('""', '"') });
      continue;
    }
    const num = take(NUM);
    if (num !== null) {
      out.push({ t: "num", v: Number(num[0]) });
      continue;
    }
    const name = take(NAME);
    if (name !== null) {
      out.push({ t: "name", v: name[0], at, end: i });
      continue;
    }
    const op = take(OP);
    if (op === null) {
      if (src.startsWith("#REF!", i)) err("#REF!");
      err("#ERROR!");
    }
    out.push({ t: "op", v: op![0], at, end: i });
  }
  return out;
};

const LEVELS: ReadonlyArray<ReadonlyArray<string>> = [["=", "<>", "<", ">", "<=", ">="], ["&"], ["+", "-"], ["*", "/"], ["^"]];
const DEPTH_MAX = 60;

const parse = (src: string): Node => {
  const ts = tokens(src);
  let i = 0;
  let depth = 0;
  const isOp = (...v: string[]): boolean => ts[i]?.t === "op" && v.includes((ts[i] as { v: string }).v);
  const level = (n: number): Node => {
    if (n === LEVELS.length) return unary();
    let a = level(n + 1);
    while (isOp(...LEVELS[n]!)) {
      const op = (ts[i++] as { v: string }).v;
      a = { k: "bin", op, a, b: level(n + 1) };
    }
    return a;
  };
  const unary = (): Node => {
    if (isOp("-", "+")) {
      const op = (ts[i++] as { v: string }).v;
      return { k: "un", op, a: unary() };
    }
    let a = atom();
    while (isOp("%")) {
      i++;
      a = { k: "un", op: "%", a };
    }
    return a;
  };
  const atom = (): Node => {
    if (++depth > DEPTH_MAX) err("#ERROR!");
    try {
      const t = ts[i++];
      if (t === undefined) return err("#ERROR!");
      if (t.t === "num" || t.t === "str") return { k: "lit", v: t.v };
      if (t.t === "ref") {
        const at = parseRef(t.v);
        return at === null ? { k: "range", sheet: t.sheet, text: t.v } : { k: "ref", sheet: t.sheet, at };
      }
      if (t.t === "name") {
        if (!isOp("(")) return /^true$/i.test(t.v) ? { k: "lit", v: true } : /^false$/i.test(t.v) ? { k: "lit", v: false } : err("#NAME?");
        i++;
        const args: Node[] = [];
        while (!isOp(")")) {
          // An argument left out is empty: IF(A1,,2).
          args.push(isOp(",", ";") ? { k: "lit", v: null } : level(0));
          if (isOp(",", ";")) {
            i++;
            if (isOp(")")) args.push({ k: "lit", v: null });
          } else if (!isOp(")")) err("#ERROR!");
        }
        i++;
        return { k: "call", name: t.v.toUpperCase(), args };
      }
      if (t.v === "(") {
        const a = level(0);
        if (!isOp(")")) err("#ERROR!");
        i++;
        return a;
      }
      return err("#ERROR!");
    } finally {
      depth--;
    }
  };
  const root = level(0);
  if (i < ts.length) err("#ERROR!");
  return root;
};

/** Whether a formula can be worked out here: it reads well and every function in it is known. */
export const isKnownFormula = (formula: string): boolean => {
  const known = (n: Node): boolean =>
    n.k === "call" ? (Object.hasOwn(F, n.name) || (LAZY as ReadonlyArray<string>).includes(n.name)) && n.args.every(known) : n.k === "un" ? known(n.a) : n.k === "bin" ? known(n.a) && known(n.b) : true;
  try {
    return known(parse(formula.slice(1)));
  } catch {
    return false;
  }
};

/** A formula with its references changed; one that comes back null is `#REF!`. Text that cannot be read stays. */
export const mapRefs = (formula: string, change: (ref: string, sheet: string | undefined) => string | null): string => {
  const src = formula.slice(1);
  let ts: Token[];
  try {
    ts = tokens(src);
  } catch {
    return formula;
  }
  let out = "";
  let at = 0;
  for (const t of ts) {
    if (t.t !== "ref") continue;
    const next = change(t.v, t.sheet);
    if (next === t.v) continue;
    // The sheet's name before it stays as it was written.
    const refAt = t.end - t.v.length;
    out += src.slice(at, next === null ? t.at : refAt) + (next ?? "#REF!");
    at = t.end;
  }
  return `=${out}${src.slice(at)}`;
};

const PART = /^(\$?)([A-Za-z]{0,3})(\$?)(\d*)$/;
/** A formula copied `rows` down and `cols` right: what is not pinned with `$` moves along. */
export const shiftFormula = (formula: string, rows: number, cols: number): string =>
  mapRefs(formula, (ref) => {
    const parts = ref.split(":").map((p) => {
      const m = PART.exec(p)!;
      const col = m[2] === "" ? "" : m[1] === "$" ? colOf(m[2]!) : colOf(m[2]!) + cols;
      const rowPinned = m[3] === "$" || (m[2] === "" && m[1] === "$");
      const row = m[4] === "" ? "" : rowPinned ? Number(m[4]) : Number(m[4]) + rows;
      if ((col !== "" && (col < 0 || col >= SHEET_MAX_COLS)) || (row !== "" && (row < 1 || row > SHEET_MAX_ROWS))) return null;
      return `${m[1]}${col === "" ? "" : colName(col)}${m[3]}${row}`;
    });
    return parts.includes(null) ? null : parts.join(":");
  });

// ------------------------------------------------------------ dates

const DAY = 86_400_000;
/** Day 1 is 1900-01-01 as spreadsheets count (from March 1900 on). */
const EPOCH = Date.UTC(1899, 11, 30);
export const serialOf = (y: number, m: number, d: number): number => Math.round((Date.UTC(y, m - 1, d) - EPOCH) / DAY);
export const dateOf = (serial: number): Date => new Date(EPOCH + Math.round(serial * DAY));
const ISO = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
/** `2026-03-01` as its serial number; null when it is no date. */
export const dateSerial = (text: string): number | null => {
  const m = ISO.exec(text.trim());
  if (m === null) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])] as const;
  const n = serialOf(y, mo, d);
  const back = dateOf(n);
  return back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? n : null;
};

// ------------------------------------------------------------ values

const num = (v: CellValue): number => {
  if (v instanceof CellError) throw v;
  if (typeof v === "number") return v;
  if (v === null || v === "") return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) ? n : (dateSerial(v) ?? err("#VALUE!"));
};
const text = (v: CellValue): string => {
  if (v instanceof CellError) throw v;
  return v === null ? "" : typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : typeof v === "number" ? String(Number(v.toPrecision(15))) : v;
};
const truth = (v: CellValue): boolean => (typeof v === "string" ? (/^true$/i.test(v) ? true : /^false$/i.test(v) || v === "" ? false : err("#VALUE!")) : num(v) !== 0);
const compare = (a: CellValue, b: CellValue): number => {
  if (a instanceof CellError) throw a;
  if (b instanceof CellError) throw b;
  const x = a ?? (typeof b === "string" ? "" : 0);
  const y = b ?? (typeof a === "string" ? "" : 0);
  if (typeof x === "string" && typeof y === "string") {
    const [p, q] = [x.toLowerCase(), y.toLowerCase()];
    return p < q ? -1 : p > q ? 1 : 0;
  }
  // Numbers come before text, text before TRUE and FALSE.
  const rank = (v: number | string | boolean): number => (typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2);
  return rank(x) !== rank(y) ? rank(x) - rank(y) : Number(x) - Number(y);
};

const cells = (args: ReadonlyArray<Arg>): CellValue[] => args.flatMap((a) => (isTable(a) ? a.flat() : [a]));
/** The numbers of the arguments: in a range only what is a number, else what can be read as one. */
const nums = (args: ReadonlyArray<Arg>): number[] =>
  args.flatMap((a) =>
    isTable(a)
      ? a.flat().flatMap((v) => {
          if (v instanceof CellError) throw v;
          return typeof v === "number" ? [v] : [];
        })
      : [num(a)],
  );
const single = (a: Arg | undefined): CellValue => (a === undefined ? null : isTable(a) ? (a[0]?.[0] ?? null) : a);
const table = (a: Arg | undefined): Table => (a === undefined ? err("#VALUE!") : isTable(a) ? a : [[a]]);

/** `">10"`, `"<>x"`, `"app*"` or a plain value, as SUMIF and its kin take it. */
const criterion = (raw: CellValue): ((v: CellValue) => boolean) => {
  if (typeof raw !== "string") return (v) => !(v instanceof CellError) && v !== null && v !== "" && compare(v, raw) === 0;
  const m = /^(<=|>=|<>|=|<|>)?(.*)$/s.exec(raw)!;
  const op = m[1] ?? "=";
  const word = m[2]!;
  const n = word.trim() === "" ? Number.NaN : Number(word);
  const wanted: CellValue = Number.isFinite(n) ? n : (dateSerial(word) ?? word);
  if (op === "=" || op === "<>") {
    const like = typeof wanted === "string" && /[*?]/.test(wanted) ? new RegExp(`^${wanted.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "is") : null;
    return (v) => {
      if (v instanceof CellError) return false;
      const same = like !== null ? typeof v === "string" && like.test(v) : wanted === "" ? v === null || v === "" : v !== null && compare(typeof wanted === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v, wanted) === 0;
      return same === (op === "=");
    };
  }
  return (v) => {
    if (v === null || v instanceof CellError || typeof v !== typeof wanted) return false;
    const c = compare(v, wanted);
    return op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
  };
};
/** The places where every (range, criterion) pair holds. */
const places = (pairs: ReadonlyArray<Arg>): boolean[] => {
  const first = table(pairs[0]).flat();
  const ok = first.map(() => true);
  for (let i = 0; i < pairs.length; i += 2) {
    const values = table(pairs[i]).flat();
    if (values.length !== first.length) err("#VALUE!");
    const holds = criterion(single(pairs[i + 1]));
    values.forEach((v, n) => {
      ok[n] = ok[n]! && holds(v);
    });
  }
  return ok;
};
const picked = (values: Table, ok: ReadonlyArray<boolean>): number[] => values.flat().flatMap((v, i) => (ok[i] === true && typeof v === "number" ? [v] : []));

const sum = (n: ReadonlyArray<number>): number => n.reduce((a, b) => a + b, 0);
const mean = (n: ReadonlyArray<number>): number => (n.length === 0 ? err("#DIV/0!") : sum(n) / n.length);
const spread = (n: ReadonlyArray<number>, less: 0 | 1): number => {
  if (n.length <= less) return err("#DIV/0!");
  const m = mean(n);
  return sum(n.map((x) => (x - m) ** 2)) / (n.length - less);
};
const roundTo = (n: number, digits: number, how: (x: number) => number): number => {
  const k = 10 ** Math.trunc(digits);
  // 1.005 * 100 is 100.49999…: judged at fifteen digits, as a spreadsheet shows it.
  return (Math.sign(n) * how(Number((Math.abs(n) * k).toPrecision(15)))) / k;
};
const sorted = (n: ReadonlyArray<number>): number[] => [...n].sort((a, b) => a - b);
const quantile = (n: ReadonlyArray<number>, q: number): number => {
  if (n.length === 0 || q < 0 || q > 1) return err("#NUM!");
  const s = sorted(n);
  const at = (s.length - 1) * q;
  const low = Math.floor(at);
  return s[low]! + (s[Math.min(low + 1, s.length - 1)]! - s[low]!) * (at - low);
};
const matchAt = (wanted: CellValue, line: ReadonlyArray<CellValue>, mode: number): number => {
  if (mode === 0) return line.findIndex(criterionExact(wanted));
  let at = -1;
  for (let i = 0; i < line.length; i++) {
    const v = line[i]!;
    if (v === null || v instanceof CellError) continue;
    const c = compare(v, wanted);
    if (mode > 0 ? c <= 0 : c >= 0) at = i;
    else break;
  }
  return at;
};
const criterionExact = (wanted: CellValue) => (typeof wanted === "string" && /[*?]/.test(wanted) ? criterion(wanted) : (v: CellValue): boolean => v !== null && !(v instanceof CellError) && compare(v, wanted) === 0);
const months = (serial: number, by: number, end: boolean): number => {
  const d = dateOf(serial);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + by;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.round((Date.UTC(y, m, end ? last : Math.min(d.getUTCDate(), last)) - EPOCH) / DAY);
};

type Fn = (args: ReadonlyArray<Arg>, now: () => number) => CellValue;
const F: Readonly<Record<string, Fn>> = {
  SUM: (a) => sum(nums(a)),
  PRODUCT: (a) => nums(a).reduce((x, y) => x * y, 1),
  AVERAGE: (a) => mean(nums(a)),
  COUNT: (a) => cells(a).filter((v) => typeof v === "number").length,
  COUNTA: (a) => cells(a).filter((v) => v !== null && v !== "").length,
  COUNTBLANK: (a) => cells(a).filter((v) => v === null || v === "").length,
  COUNTUNIQUE: (a) => new Set(cells(a).filter((v) => v !== null && v !== "").map((v) => (v instanceof CellError ? v.code : text(v).toLowerCase()))).size,
  MIN: (a) => (nums(a).length === 0 ? 0 : nums(a).reduce((x, y) => Math.min(x, y))),
  MAX: (a) => (nums(a).length === 0 ? 0 : nums(a).reduce((x, y) => Math.max(x, y))),
  MEDIAN: (a) => quantile(nums(a), 0.5),
  PERCENTILE: (a) => quantile(nums([a[0] ?? null]), num(single(a[1]))),
  QUARTILE: (a) => quantile(nums([a[0] ?? null]), num(single(a[1])) / 4),
  LARGE: (a) => sorted(nums([a[0] ?? null])).at(-num(single(a[1]))) ?? err("#NUM!"),
  SMALL: (a) => sorted(nums([a[0] ?? null]))[num(single(a[1])) - 1] ?? err("#NUM!"),
  RANK: (a) => {
    const n = num(single(a[0]));
    const all = nums([a[1] ?? null]);
    return all.includes(n) ? 1 + all.filter((x) => (truth(single(a[2])) ? x < n : x > n)).length : err("#N/A");
  },
  STDEV: (a) => Math.sqrt(spread(nums(a), 1)),
  STDEVP: (a) => Math.sqrt(spread(nums(a), 0)),
  VAR: (a) => spread(nums(a), 1),
  VARP: (a) => spread(nums(a), 0),
  ABS: (a) => Math.abs(num(single(a[0]))),
  SIGN: (a) => Math.sign(num(single(a[0]))),
  INT: (a) => Math.floor(num(single(a[0]))),
  ROUND: (a) => roundTo(num(single(a[0])), num(single(a[1])), Math.round),
  ROUNDUP: (a) => roundTo(num(single(a[0])), num(single(a[1])), Math.ceil),
  ROUNDDOWN: (a) => roundTo(num(single(a[0])), num(single(a[1])), Math.floor),
  TRUNC: (a) => roundTo(num(single(a[0])), num(single(a[1])), Math.floor),
  CEILING: (a) => {
    const by = a[1] === undefined ? 1 : num(single(a[1]));
    return by === 0 ? 0 : Number((Math.ceil(num(single(a[0])) / by) * by).toPrecision(15));
  },
  FLOOR: (a) => {
    const by = a[1] === undefined ? 1 : num(single(a[1]));
    return by === 0 ? err("#DIV/0!") : Number((Math.floor(num(single(a[0])) / by) * by).toPrecision(15));
  },
  MOD: (a) => {
    const [n, d] = [num(single(a[0])), num(single(a[1]))];
    return d === 0 ? err("#DIV/0!") : n - d * Math.floor(n / d);
  },
  POWER: (a) => finite(num(single(a[0])) ** num(single(a[1]))),
  SQRT: (a) => finite(Math.sqrt(num(single(a[0])))),
  EXP: (a) => finite(Math.exp(num(single(a[0])))),
  LN: (a) => finite(Math.log(num(single(a[0])))),
  LOG: (a) => finite(Math.log(num(single(a[0]))) / Math.log(a[1] === undefined ? 10 : num(single(a[1])))),
  LOG10: (a) => finite(Math.log10(num(single(a[0])))),
  PI: () => Math.PI,
  SUMPRODUCT: (a) => {
    const all = a.map((x) => table(x).flat());
    if (all.some((l) => l.length !== all[0]!.length)) err("#VALUE!");
    return sum(all[0]!.map((_, i) => all.reduce((p, l) => p * (typeof l[i] === "number" ? (l[i] as number) : l[i] === true ? 1 : 0), 1)));
  },
  SUMIF: (a) => sum(picked(table(a[2] ?? a[0]), places([a[0] ?? null, a[1] ?? null]))),
  COUNTIF: (a) => places([a[0] ?? null, a[1] ?? null]).filter(Boolean).length,
  AVERAGEIF: (a) => mean(picked(table(a[2] ?? a[0]), places([a[0] ?? null, a[1] ?? null]))),
  SUMIFS: (a) => sum(picked(table(a[0]), places(a.slice(1)))),
  AVERAGEIFS: (a) => mean(picked(table(a[0]), places(a.slice(1)))),
  COUNTIFS: (a) => places(a).filter(Boolean).length,
  MINIFS: (a) => picked(table(a[0]), places(a.slice(1))).reduce((x, y) => Math.min(x, y), Infinity) % Infinity || 0,
  MAXIFS: (a) => picked(table(a[0]), places(a.slice(1))).reduce((x, y) => Math.max(x, y), -Infinity) % Infinity || 0,
  AND: (a) => cells(a).filter((v) => v !== null).every(truth),
  OR: (a) => cells(a).filter((v) => v !== null).some(truth),
  XOR: (a) => cells(a).filter((v) => v !== null && truth(v)).length % 2 === 1,
  NOT: (a) => !truth(single(a[0])),
  ISBLANK: (a) => single(a[0]) === null,
  ISNUMBER: (a) => typeof single(a[0]) === "number",
  ISTEXT: (a) => typeof single(a[0]) === "string",
  CONCAT: (a) => cells(a).map(text).join(""),
  CONCATENATE: (a) => cells(a).map(text).join(""),
  TEXTJOIN: (a) => {
    const all = cells(a.slice(2)).map(text);
    return (truth(single(a[1])) ? all.filter((t) => t !== "") : all).join(text(single(a[0])));
  },
  LEN: (a) => text(single(a[0])).length,
  LEFT: (a) => text(single(a[0])).slice(0, a[1] === undefined ? 1 : Math.max(0, num(single(a[1])))),
  RIGHT: (a) => {
    const n = a[1] === undefined ? 1 : Math.max(0, num(single(a[1])));
    return n === 0 ? "" : text(single(a[0])).slice(-n);
  },
  MID: (a) => {
    const at = num(single(a[1]));
    return at < 1 ? err("#VALUE!") : text(single(a[0])).slice(at - 1, at - 1 + Math.max(0, num(single(a[2]))));
  },
  UPPER: (a) => text(single(a[0])).toUpperCase(),
  LOWER: (a) => text(single(a[0])).toLowerCase(),
  PROPER: (a) => text(single(a[0])).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, b: string, c: string) => b + c.toUpperCase()),
  TRIM: (a) => text(single(a[0])).trim().replace(/ +/g, " "),
  REPT: (a) => {
    const n = Math.max(0, Math.trunc(num(single(a[1]))));
    const t = text(single(a[0]));
    return n * t.length > 10_000 ? err("#VALUE!") : t.repeat(n);
  },
  SUBSTITUTE: (a) => {
    const [t, from, to] = [text(single(a[0])), text(single(a[1])), text(single(a[2]))];
    if (from === "") return t;
    if (a[3] === undefined) return t.replaceAll(from, () => to);
    let n = num(single(a[3]));
    return t.replaceAll(from, (m) => (--n === 0 ? to : m));
  },
  FIND: (a) => {
    const at = text(single(a[1])).indexOf(text(single(a[0])), a[2] === undefined ? 0 : num(single(a[2])) - 1);
    return at < 0 ? err("#VALUE!") : at + 1;
  },
  SEARCH: (a) => {
    const at = text(single(a[1])).toLowerCase().indexOf(text(single(a[0])).toLowerCase(), a[2] === undefined ? 0 : num(single(a[2])) - 1);
    return at < 0 ? err("#VALUE!") : at + 1;
  },
  VALUE: (a) => num(single(a[0])),
  TEXT: (a) => formatText(num(single(a[0])), text(single(a[1]))),
  DATE: (a) => serialOf(num(single(a[0])), num(single(a[1])), num(single(a[2]))),
  DATEVALUE: (a) => dateSerial(text(single(a[0]))) ?? err("#VALUE!"),
  TODAY: (_, now) => Math.floor(now()),
  NOW: (_, now) => now(),
  YEAR: (a) => dateOf(num(single(a[0]))).getUTCFullYear(),
  MONTH: (a) => dateOf(num(single(a[0]))).getUTCMonth() + 1,
  DAY: (a) => dateOf(num(single(a[0]))).getUTCDate(),
  WEEKDAY: (a) => {
    const d = dateOf(num(single(a[0]))).getUTCDay();
    const kind = a[1] === undefined ? 1 : num(single(a[1]));
    return kind === 1 ? d + 1 : kind === 2 ? ((d + 6) % 7) + 1 : (d + 6) % 7;
  },
  DAYS: (a) => Math.floor(num(single(a[0]))) - Math.floor(num(single(a[1]))),
  EDATE: (a) => months(num(single(a[0])), Math.trunc(num(single(a[1]))), false),
  EOMONTH: (a) => months(num(single(a[0])), Math.trunc(num(single(a[1]))), true),
  VLOOKUP: (a) => {
    const t = table(a[1]);
    const row = matchAt(single(a[0]), t.map((r) => r[0] ?? null), a[3] === undefined || truth(single(a[3])) ? 1 : 0);
    const col = num(single(a[2])) - 1;
    return row < 0 ? err("#N/A") : col < 0 || col >= (t[0]?.length ?? 0) ? err("#REF!") : (t[row]![col] ?? null);
  },
  HLOOKUP: (a) => {
    const t = table(a[1]);
    const col = matchAt(single(a[0]), t[0] ?? [], a[3] === undefined || truth(single(a[3])) ? 1 : 0);
    const row = num(single(a[2])) - 1;
    return col < 0 ? err("#N/A") : row < 0 || row >= t.length ? err("#REF!") : (t[row]![col] ?? null);
  },
  XLOOKUP: (a) => {
    const at = matchAt(single(a[0]), table(a[1]).flat(), 0);
    return at >= 0 ? (table(a[2]).flat()[at] ?? null) : a[3] === undefined ? err("#N/A") : single(a[3]);
  },
  MATCH: (a) => {
    const at = matchAt(single(a[0]), table(a[1]).flat(), a[2] === undefined ? 1 : num(single(a[2])));
    return at < 0 ? err("#N/A") : at + 1;
  },
  INDEX: (a) => {
    const t = table(a[0]);
    const row = a[1] === undefined ? 1 : num(single(a[1]));
    // In one row or one column, one number is enough.
    const [r, c] = a[2] !== undefined ? [row, num(single(a[2]))] : t.length === 1 ? [1, row] : [row, 1];
    const v = t[r - 1]?.[c - 1];
    return v === undefined ? err("#REF!") : v;
  },
  CHOOSE: (a) => (a[num(single(a[0]))] === undefined || num(single(a[0])) < 1 ? err("#VALUE!") : single(a[num(single(a[0]))])),
  ROWS: (a) => table(a[0]).length,
  COLUMNS: (a) => table(a[0])[0]?.length ?? 0,
  TRUE: () => true,
  FALSE: () => false,
  NA: () => err("#N/A"),
  PMT: (a) => {
    const [rate, n, pv, fv] = [num(single(a[0])), num(single(a[1])), num(single(a[2])), num(single(a[3]))];
    if (n === 0) return err("#DIV/0!");
    return rate === 0 ? -(pv + fv) / n : finite((-rate * (pv * (1 + rate) ** n + fv)) / ((1 + rate) ** n - 1));
  },
  NPV: (a) => sum(nums(a.slice(1)).map((v, i) => v / (1 + num(single(a[0]))) ** (i + 1))),
};
const finite = (n: number): number => (Number.isFinite(n) ? n : err("#NUM!"));
/** Worked out one argument at a time: what is not needed is not looked at. */
const LAZY = ["IF", "IFS", "IFERROR", "IFNA", "ISERROR", "SWITCH"] as const;
export const SHEET_FUNCTIONS: ReadonlyArray<string> = [...Object.keys(F), ...LAZY].sort();

// ------------------------------------------------------------ showing numbers

const grouped = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
export const formatNumber = (n: number, digits: number, group: boolean): string => {
  const s = Math.abs(roundTo(n, digits, Math.round)).toFixed(digits);
  const [whole = "0", rest] = s.split(".");
  const body = `${group ? grouped(whole) : whole}${rest === undefined ? "" : `.${rest}`}`;
  return n < 0 && /[1-9]/.test(body) ? `-${body}` : body;
};
const two = (n: number): string => String(n).padStart(2, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** TEXT's formats: `0.00`, `#,##0`, `0%`, `yyyy-mm-dd`, `d mmm yyyy`, `dddd`. */
export const formatText = (n: number, pattern: string): string => {
  if (/[ymd]/i.test(pattern) && !/[0#]/.test(pattern)) {
    const d = dateOf(n);
    const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
    return pattern.replace(/y+|m+|d+/gi, (p) => {
      const c = p[0]!.toLowerCase();
      if (c === "y") return p.length <= 2 ? two(y % 100) : String(y);
      if (c === "m") return p.length === 1 ? String(m + 1) : p.length === 2 ? two(m + 1) : p.length === 3 ? MONTHS[m]!.slice(0, 3) : MONTHS[m]!;
      return p.length === 1 ? String(day) : p.length === 2 ? two(day) : p.length === 3 ? WEEKDAYS[d.getUTCDay()]!.slice(0, 3) : WEEKDAYS[d.getUTCDay()]!;
    });
  }
  const m = /[#0,]*0?(?:\.(0+))?(%)?/.exec(pattern);
  const spot = /[#0]/.exec(pattern);
  if (m === null || spot === null) return pattern;
  const body = /[#0][#0,]*(?:\.[0#]+)?%?/.exec(pattern)!;
  const digits = (/\.([0#]+)/.exec(body[0])?.[1] ?? "").length;
  const percent = body[0].endsWith("%");
  const shown = formatNumber(percent ? n * 100 : n, digits, body[0].includes(","));
  return `${pattern.slice(0, body.index)}${shown}${percent ? "%" : ""}${pattern.slice(body.index + body[0].length)}`;
};

// ------------------------------------------------------------ working out

/** What a cell holds when it is no formula: a number, a date's number, TRUE or FALSE, or text (`'` before it keeps it text). */
export const literal = (raw: string): CellValue => {
  if (raw === "") return null;
  if (raw.startsWith("'")) return raw.slice(1);
  const t = raw.trim();
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return Number(t);
  if (/^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) return Number(t.replaceAll(",", ""));
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)%$/.test(t)) return Number((Number(t.slice(0, -1)) / 100).toPrecision(15));
  if (/^true$/i.test(t)) return true;
  if (/^false$/i.test(t)) return false;
  return dateSerial(t) ?? raw;
};

export interface FormulaSource {
  /** The sheet with this name (as a formula writes it), or undefined. */
  readonly sheet: (name: string) => string | undefined;
  readonly raw: (sheet: string, at: CellAt) => string;
  readonly size: (sheet: string) => { readonly rows: number; readonly cols: number };
  /** Now, as a date's number. */
  readonly now: () => number;
}
const RANGE_MAX = 200_000;
/** How deep cells may lean on each other before it is taken for a circle (the stack ends there). */
const CHAIN_MAX = 1200;

/** Every cell's value, worked out when asked for and kept: a new one for each state of the sheets. */
export const makeEvaluator = (src: FormulaSource): ((sheet: string, at: CellAt) => CellValue) => {
  const done = new Map<string, CellValue>();
  const open = new Set<string>();
  const trees = new Map<string, Node | CellError>();
  const tree = (formula: string): Node | CellError => {
    let t = trees.get(formula);
    if (t === undefined) {
      try {
        t = parse(formula);
      } catch (e) {
        t = e instanceof CellError ? e : new CellError("#ERROR!");
      }
      trees.set(formula, t);
    }
    return t;
  };
  const value = (sheet: string, at: CellAt): CellValue => {
    const key = `${sheet} ${at.row} ${at.col}`;
    const known = done.get(key);
    if (known !== undefined) return known;
    const raw = src.raw(sheet, at);
    if (!raw.startsWith("=") || raw.length === 1) {
      const v = literal(raw);
      done.set(key, v);
      return v;
    }
    if (open.has(key) || open.size > CHAIN_MAX) return new CellError("#CYCLE!");
    open.add(key);
    let v: CellValue;
    try {
      const t = tree(raw.slice(1));
      v = t instanceof CellError ? t : single(evaluate(t, sheet));
      if (typeof v === "number" && !Number.isFinite(v)) v = new CellError("#NUM!");
    } catch (e) {
      v = e instanceof CellError ? e : new CellError("#ERROR!");
    }
    open.delete(key);
    done.set(key, v);
    return v;
  };
  const evaluate = (n: Node, here: string): Arg => {
    switch (n.k) {
      case "lit":
        return n.v;
      case "ref":
        return value(sheetOf(n.sheet, here), n.at);
      case "range": {
        const sheet = sheetOf(n.sheet, here);
        const size = src.size(sheet);
        const r = parseRange(n.text, size) ?? err("#REF!");
        // Past the last cell there is nothing: a long range costs what is in it.
        const rows = Math.min(r.to.row, Math.max(r.from.row, size.rows - 1)) - r.from.row + 1;
        const cols = r.to.col - r.from.col + 1;
        if (rows * cols > RANGE_MAX) err("#NUM!");
        return Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (__, j) => value(sheet, { row: r.from.row + i, col: r.from.col + j })));
      }
      case "un": {
        const a = num(single(evaluate(n.a, here)));
        return n.op === "-" ? -a : n.op === "%" ? a / 100 : a;
      }
      case "bin": {
        const a = single(evaluate(n.a, here));
        const b = single(evaluate(n.b, here));
        switch (n.op) {
          case "&":
            return text(a) + text(b);
          case "+":
            return num(a) + num(b);
          case "-":
            return num(a) - num(b);
          case "*":
            return num(a) * num(b);
          case "/":
            return num(b) === 0 ? (num(a), err("#DIV/0!")) : num(a) / num(b);
          case "^":
            return finite(num(a) ** num(b));
          case "=":
            return compare(a, b) === 0;
          case "<>":
            return compare(a, b) !== 0;
          case "<":
            return compare(a, b) < 0;
          case ">":
            return compare(a, b) > 0;
          case "<=":
            return compare(a, b) <= 0;
          default:
            return compare(a, b) >= 0;
        }
      }
      case "call":
        return callFn(n.name, n.args, here);
    }
  };
  const sheetOf = (name: string | undefined, here: string): string => (name === undefined ? here : (src.sheet(name) ?? err("#REF!")));
  /** The argument's value with its error as a value. */
  const caught = (n: Node | undefined, here: string): CellValue => {
    if (n === undefined) return null;
    try {
      return single(evaluate(n, here));
    } catch (e) {
      return e instanceof CellError ? e : new CellError("#ERROR!");
    }
  };
  const callFn = (name: string, args: ReadonlyArray<Node>, here: string): Arg => {
    const at = (i: number): Arg => (args[i] === undefined ? null : evaluate(args[i], here));
    switch (name) {
      case "IF":
        return truth(single(at(0))) ? at(1) : args.length < 3 ? false : at(2);
      case "IFS":
        for (let i = 0; i + 1 < args.length; i += 2) if (truth(single(at(i)))) return at(i + 1);
        return err("#N/A");
      case "IFERROR":
      case "IFNA": {
        const v = caught(args[0], here);
        return v instanceof CellError && (name === "IFERROR" || v.code === "#N/A") ? at(1) : v;
      }
      case "ISERROR":
        return caught(args[0], here) instanceof CellError;
      case "SWITCH": {
        const v = single(at(0));
        let i = 1;
        for (; i + 1 < args.length; i += 2) if (compare(v, single(at(i))) === 0) return at(i + 1);
        return i < args.length ? at(i) : err("#N/A");
      }
      default: {
        const fn = Object.hasOwn(F, name) ? F[name] : undefined;
        if (fn === undefined) return err("#NAME?");
        return fn(args.map((a) => evaluate(a, here)), src.now);
      }
    }
  };
  return value;
};
