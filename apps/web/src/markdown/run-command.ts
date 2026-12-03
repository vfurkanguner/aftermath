/*
 * The ▶ (run in terminal) control on agent-authored shell fences: which fences get it, and the
 * bytes a click types into the terminal. Pure, so the rules are unit-tested.
 *
 * Rules (the conventions of VS Code's "Run in Terminal", Warp and GitHub's `console` fences):
 *  - only shell fences (bash, sh, zsh, shell, console, …), never a language the shell cannot run;
 *  - what is typed is what bash would read: comments are cut out before typing, because
 *    interactive zsh (`interactive_comments` off by default) would otherwise run them — for
 *    `npm i # deps; rm -rf x` it would run the `rm`. Heredoc bodies and quoted text are kept as
 *    written;
 *  - a `console`-style block (first line prefixed `$ ` or `% `) runs only its prompt lines,
 *    without the prompt, and never the output lines shown between them; a prompt line that is not
 *    complete on its own line (`\`, `|`, `&&`, heredocs, open quotes…) gives no ▶ at all, and
 *    neither does a block that mixes plain lines with prompt lines further down;
 *  - no block that would leave the shell waiting (open quote, `(`, `if` without `fi`, a trailing
 *    `&&`, a heredoc without its terminator…) gets ▶: the next run would be read into it;
 *  - a block with control characters (tab, ^C, ESC…) gets no ▶: they are keys to the shell;
 *  - every line ends with Enter (`\r`, what a key press sends), so the shell runs the lines in
 *    order, and in a plain block `\` continuations and heredocs work as typed;
 *  - nothing runs while the fence is still streaming, and a block that holds no command (blank,
 *    comments only) gets no button.
 * When in doubt the block gets no ▶ (it can still be copied).
 */

const SHELL_LANGUAGES: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "shellscript",
  "shell-session",
  "shellsession",
  "console",
  "terminal",
]);

export const isShellLanguage = (language: string): boolean => SHELL_LANGUAGES.has(language.toLowerCase());

/** A console prompt, at column 0 only (an indented `% Total` is curl's progress header, i.e. output). */
const PROMPT = /^[$%] /;
/**
 * Control characters (other than the newline) are keys to a shell: a tab completes, ^C cancels,
 * ^U kills the line, ESC starts a sequence. What would be typed is then not what the block shows.
 */
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f]/;
/** A last line ending in one of these leaves the command unfinished. */
const OPEN_AT_END = /(?:\|&?|&&|(?<![\w/.-])(?:then|do|else|elif))$/;
/** Characters that end an unquoted word. `{` and `}` do not (`${#x}`, `{a,b}`). */
const WORD_END = /[\s;&|()<>]/;
/** Compound commands, counted at command position only. */
const OPEN_WORDS: ReadonlySet<string> = new Set(["if", "case", "for", "while", "until", "select"]);
const CLOSE_WORDS: ReadonlySet<string> = new Set(["fi", "esac", "done"]);
/** Words after which the next word is a command again. */
const KEEP_COMMAND_START: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "!",
  "time",
  "{",
]);
/** `<<` + optional `-` + the delimiter word: `EOF`, `'EOF'`, `"EOF"`, `\EOF`. */
const HEREDOC_DELIM = /^<<(-?)[ ]*\\?(?:'([^']+)'|"([^"]+)"|([^\s;&|<>()'"]+))/;

interface Lexed {
  /** The lines as typed: comments cut out (empty comment lines dropped), heredoc bodies verbatim. */
  readonly lines: string[];
  /** Typing `lines` leaves the shell waiting for more input. */
  readonly open: boolean;
  /** Holds a heredoc. */
  readonly heredoc: boolean;
}

/**
 * A small bash lexer, enough to know what a block types and whether it ends complete. Tracks
 * quotes (`'…'`, `"…"`, backticks, `$'…'`), escapes, `(`/`{` depth, `$((…))` arithmetic (whose
 * `<<` is a shift), comments (a `#` starting an unquoted word), heredocs (bodies up to their
 * terminator, `<<-` with tabs) and compound-command words at command position.
 */
const lex = (text: string): Lexed => {
  const out: string[] = [];
  let quote: "'" | '"' | "`" | "$'" | null = null;
  let depth = 0;
  const arith: number[] = [];
  let opens = 0;
  let closes = 0;
  const heredocs: { delim: string; tabs: boolean }[] = [];
  let sawHeredoc = false;
  let brokenContinuation = false;
  let commandStart = true;
  let continued = false;
  let word = "";
  const endWord = (): void => {
    if (word === "") return;
    if (commandStart) {
      if (OPEN_WORDS.has(word)) opens += 1;
      else if (CLOSE_WORDS.has(word)) closes += 1;
      commandStart = KEEP_COMMAND_START.has(word);
    }
    word = "";
  };

  for (const line of text.split("\n")) {
    if (heredocs.length > 0 && quote === null && !continued) {
      out.push(line);
      const h = heredocs[0]!;
      if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.delim) heredocs.shift();
      continue;
    }
    let built = "";
    let commented = false;
    let lineContinues = false;
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i]!;
      if (quote === "'") {
        built += c;
        word += c;
        if (c === "'") quote = null;
        continue;
      }
      if (quote === "$'") {
        built += c;
        word += c;
        if (c === "\\" && i + 1 < line.length) {
          built += line[i + 1];
          word += line[i + 1];
          i += 1;
        } else if (c === "'") {
          quote = null;
        }
        continue;
      }
      if (c === "\\") {
        if (i === line.length - 1) {
          built += c;
          lineContinues = true;
          break;
        }
        built += c + line[i + 1];
        word += c + line[i + 1];
        i += 1;
        continue;
      }
      if (quote !== null) {
        built += c;
        word += c;
        if (c === quote) quote = null;
        continue;
      }
      // Unquoted from here.
      if (c === "#" && word === "") {
        commented = true;
        break;
      }
      if (c === "$" && line[i + 1] === "'") {
        quote = "$'";
        built += "$'";
        word += "$'";
        i += 1;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        quote = c;
        built += c;
        word += c;
        continue;
      }
      if (c === "$" && line.startsWith("$((", i)) arith.push(depth);
      if (line.startsWith("<<<", i)) {
        // A here-string: one word of input, not a heredoc.
        endWord();
        built += "<<<";
        i += 2;
        continue;
      }
      if (c === "<" && line.startsWith("<<", i) && arith.length === 0) {
        const m = HEREDOC_DELIM.exec(line.slice(i));
        if (m !== null) {
          endWord();
          heredocs.push({ delim: m[2] ?? m[3] ?? m[4]!, tabs: m[1] === "-" });
          sawHeredoc = true;
          built += m[0];
          i += m[0].length - 1;
          continue;
        }
      }
      if (c === "(" || c === "{") depth += 1;
      if (c === ")" || c === "}") {
        depth = Math.max(0, depth - 1);
        if (arith.length > 0 && depth <= arith[arith.length - 1]!) arith.pop();
      }
      if (WORD_END.test(c)) {
        endWord();
        if (c === ";" || c === "&" || c === "|" || c === "(") commandStart = true;
        built += c;
        continue;
      }
      built += c;
      word += c;
    }
    if (quote === null && !lineContinues) {
      endWord();
      commandStart = true;
    }
    if (commented) {
      built = built.replace(/\s+$/, "");
      if (built.trim() === "") {
        // A comment line inside a `\` continuation ends the command in bash; dropping it would
        // join the lines around it instead. Not reproduced: the block gets no ▶.
        if (continued) brokenContinuation = true;
        continued = lineContinues;
        continue;
      }
    }
    continued = lineContinues;
    out.push(built);
  }
  const last = out.findLast((line) => line.trim() !== "");
  const open =
    quote !== null ||
    continued ||
    brokenContinuation ||
    depth > 0 ||
    opens > closes ||
    heredocs.length > 0 ||
    (last !== undefined && OPEN_AT_END.test(last.trimEnd()));
  return { lines: out, open, heredoc: sawHeredoc };
};

const isBlank = (line: string): boolean => line.trim() === "";
const isComment = (line: string): boolean => line.trim().startsWith("#");

/**
 * The command lines a click types, or `null` when the block has nothing to run, or cannot be run
 * safely. A block whose first line (after leading comments) is a prompt is a console transcript:
 * only its prompt lines run, each complete on its own line. A block with a prompt line further
 * down is ambiguous (a script printing one, or a transcript under a heading): no ▶. Otherwise the
 * block runs as bash reads it, and must end complete. Only CRLF is normalised: a trailing `\ ` is
 * an escaped space, never trimmed.
 */
export const commandLines = (code: string): string[] | null => {
  // Trailing blank lines are never typed, so they must not end a `\` continuation in the lexer either.
  const normalised = code.replace(/\r\n?/g, "\n").replace(/(?:\n[ ]*)+$/, "");
  if (CONTROL.test(normalised)) return null;
  const lines = normalised.split("\n");
  const firstLine = lines.find((line) => !isBlank(line) && !isComment(line));
  if (firstLine === undefined) return null;
  let picked: string[];
  if (PROMPT.test(firstLine)) {
    picked = [];
    for (const line of lines) {
      if (!PROMPT.test(line)) continue;
      const lexed = lex(line.replace(PROMPT, ""));
      if (lexed.open || lexed.heredoc) return null;
      picked.push(...lexed.lines);
    }
  } else if (lines.some((line) => PROMPT.test(line))) {
    return null;
  } else {
    const lexed = lex(normalised);
    if (lexed.open) return null;
    picked = lexed.lines;
  }
  while (picked.length > 0 && isBlank(picked[picked.length - 1]!)) picked.pop();
  while (picked.length > 0 && isBlank(picked[0]!)) picked.shift();
  return picked.length > 0 ? picked : null;
};

/** The terminal input for `lines`: each line followed by Enter. */
export const terminalInput = (lines: readonly string[]): string => lines.map((line) => `${line}\r`).join("");
