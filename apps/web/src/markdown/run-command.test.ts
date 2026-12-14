import { describe, expect, test } from "vite-plus/test";
import { commandLines, commandsToLookUp, isShellLanguage, shellBlock, terminalInput } from "./run-command";

describe("isShellLanguage", () => {
  test("shell fences only", () => {
    for (const l of ["bash", "sh", "zsh", "shell", "console", "Bash"]) expect(isShellLanguage(l)).toBe(true);
    for (const l of ["", "ts", "python", "json", "powershell", "mermaid"]) expect(isShellLanguage(l)).toBe(false);
  });
});

describe("commandLines: plain blocks", () => {
  test("every line, in order, exactly as written", () => {
    expect(commandLines("cd /tmp\ngit worktree prune\ngit branch -D x\n")).toEqual([
      "cd /tmp",
      "git worktree prune",
      "git branch -D x",
    ]);
  });

  test("CRLF normalised, blank edges dropped, trailing spaces kept (`\\ ` is an escaped space)", () => {
    expect(commandLines("\r\n  ls\r\npwd\r\n\r\n")).toEqual(["  ls", "pwd"]);
    expect(commandLines("echo a\\ \nb")).toEqual(["echo a\\ ", "b"]);
  });

  test("common blocks run", () => {
    for (const block of [
      "cd x\nnpm install",
      'git add -A && git commit -m "add support for X if needed"',
      "export FOO=bar",
      "grep 'foo$' file\nrg '^TODO$' src",
      'docker run \\\n  -v "$PWD":/w \\\n  img',
      "for f in *.ts; do\n  echo $f\ndone",
      "if [ -f x ]; then\n  rm x\nfi",
      "cat <<< hi",
      "cd src/in",
      "echo $((1<<n)) ${#x} a#b {a,b}",
      "sleep 1 &",
      "case $x in\n  a) echo a ;;\nesac",
    ]) {
      expect(commandLines(block), block).toEqual(block.split("\n"));
    }
  });

  test("heredocs are typed verbatim, their bodies are not read as shell", () => {
    const block = "cat > f <<'EOF'\n# don't edit (generated\nInstall for macOS\nEOF\nls";
    expect(commandLines(block)).toEqual(block.split("\n"));
  });

  test("plain lines with a prompt line further down are ambiguous: no ▶", () => {
    expect(commandLines("cat <<EOF > README\n$ npm i\nEOF\nrm -rf build")).toBeNull();
    expect(commandLines("echo setup\n$ npm i\nadded 3 packages")).toBeNull();
  });

  test("control characters (keys to the shell) get no ▶", () => {
    expect(commandLines("ls\x03")).toBeNull();
    expect(commandLines("echo\ta")).toBeNull();
    expect(commandLines("echo \x1b[2J")).toBeNull();
  });

  test("comments are cut out as bash reads them (zsh would run them)", () => {
    expect(commandLines("# don't run this\nls\n  # nor this\npwd")).toEqual(["ls", "pwd"]);
    expect(commandLines("npm i # deps; rm -rf x")).toEqual(["npm i"]);
    expect(commandLines("# Create config; rm -rf build\ncat > f <<EOF\n# kept\nEOF")).toEqual([
      "cat > f <<EOF",
      "# kept",
      "EOF",
    ]);
    expect(commandLines('echo "# not a comment" \'#\' a#b')).toEqual(['echo "# not a comment" \'#\' a#b']);
  });

  test("a block that leaves the shell waiting gets no ▶ (a later run would join it)", () => {
    for (const block of [
      "make build &&",
      "make build && # then test",
      'echo "abc',
      "cat <<EOF\nhi",
      "cat <<EOF\nhi\n  EOF",
      "foo \\",
      "foo \\\n",
      "docker run \\\n  img \\\n\n  ",
      "docker run \\\n  # note\n  img",
      "echo a \\\n# c",
      "if true; then\n  echo y",
      "for x in a; do\n  echo done",
      "echo $(ls",
      "echo `ls",
      "echo $'a\\'",
      "cat x |",
    ]) {
      expect(commandLines(block), block).toBeNull();
    }
  });

  test("nothing to run: blank or comments only", () => {
    expect(commandLines("")).toBeNull();
    expect(commandLines("\n  \n")).toBeNull();
    expect(commandLines("# just a note\n")).toBeNull();
  });
});

describe("commandLines: console transcripts", () => {
  test("only the prompt lines run, without the prompt", () => {
    expect(commandLines("$ ls\nfile-a\nfile-b\n$ pwd\n/tmp")).toEqual(["ls", "pwd"]);
    expect(commandLines("% echo hi\nhi")).toEqual(["echo hi"]);
  });

  test("an indented `% ` output line (curl's progress header) is output", () => {
    expect(commandLines("$ curl -O u\n  % Total    % Received % Xferd\n100 1 0")).toEqual(["curl -O u"]);
  });

  test("leading comments and trailing comments are not typed", () => {
    expect(commandLines("# install deps\n$ npm i\nadded 3 packages")).toEqual(["npm i"]);
    expect(commandLines("$ ls # what's here\nfile")).toEqual(["ls"]);
  });

  test("a trailing `&` is a complete (background) command; `$((1<<n))` is a shift", () => {
    expect(commandLines("$ sleep 1 &\n[1] 123")).toEqual(["sleep 1 &"]);
    expect(commandLines("$ echo $((1<<n))\n2\n$ ls")).toEqual(["echo $((1<<n))", "ls"]);
  });

  test("a prompt line not complete on its own line gets no ▶: its input and output cannot be told apart", () => {
    for (const block of [
      '$ docker run \\\n    -v "$PWD":/w \\\n    img\nabc123',
      "$ cat <<'EOF' > f\nhi\nEOF\n$ cat f\nhi",
      "$ make build &&\n    make test\nok\n$ rm -rf dist",
      "$ cat file |\n  grep x",
      "$ cat x |&\nout",
      '$ echo "a\nb"',
      "$ (\ncd x)",
      "$ if true; then\necho y; fi",
      "$ for f in a b\nout",
      "$ echo $(ls\nout",
      "$ make && # then test\nout",
    ]) {
      expect(commandLines(block), block).toBeNull();
    }
  });

  test("balanced quotes and escapes do not count as open", () => {
    expect(commandLines("$ echo a\\\\b\nout")).toEqual(["echo a\\\\b"]);
    expect(commandLines(`$ echo "it's" 'a "b"' \\"\nout`)).toEqual([`echo "it's" 'a "b"' \\"`]);
    expect(commandLines("$ for f in a; do echo $f; done\na")).toEqual(["for f in a; do echo $f; done"]);
  });
});

describe("terminalInput", () => {
  test("each line ends with Enter", () => {
    expect(terminalInput(["a", "b"])).toBe("a\rb\r");
  });
});

describe("shellBlock heads: each command's first word, for an unlabeled fence", () => {
  const heads = (code: string) => shellBlock(code)?.heads ?? null;

  test("pipes, lists, compound commands and substitutions each start a command", () => {
    expect(heads("xattr -dr com.apple.quarantine /Applications/Aftermath.app")).toEqual(["xattr"]);
    expect(heads("cd x && npm i | tee log; git status")).toEqual(["cd", "npm", "tee", "git"]);
    expect(heads("if [ -f x ]; then\n  rm x\nfi")).toEqual(["if", "[", "then", "rm", "fi"]);
    expect(heads("echo $(date)")).toEqual(["echo", "date"]);
  });

  test("assignments, redirections, arithmetic and heredoc bodies are not commands", () => {
    expect(heads("FOO=1 BAR=2 make build")).toEqual(["make"]);
    expect(heads("make 2>&1 | grep err")).toEqual(["make", "grep"]);
    expect(heads("make &>log")).toEqual(["make"]);
    expect(heads("echo $((1<<n))")).toEqual(["echo"]);
    expect(heads("cat <<EOF\nnot a command\nEOF")).toEqual(["cat"]);
  });

  test("a console block's commands are its prompt lines'", () => {
    expect(heads("$ ls -la\ntotal 0\n$ pwd")).toEqual(["ls", "pwd"]);
  });

  test("the waiting-shell refusals still hold", () => {
    expect(shellBlock('echo "open')).toBeNull();
    expect(shellBlock("# only a comment")).toBeNull();
  });
});

describe("commandsToLookUp", () => {
  test("shell words need no lookup; the rest are asked of the PATH", () => {
    expect(commandsToLookUp(["cd", "xattr", "git", "xattr"])).toEqual(["xattr", "git"]);
    expect(commandsToLookUp(["if", "[", "then", "npm", "fi"])).toEqual(["npm"]);
    expect(commandsToLookUp(["/usr/bin/open", "~/bin/x"])).toEqual(["/usr/bin/open", "~/bin/x"]);
  });

  test("prose, quoted or expanded words and relative paths are never commands", () => {
    for (const head of ['"$HOME/x"', "$EDITOR", "./run", "Hello,", "src/app.ts"]) {
      expect(commandsToLookUp(["ls", head]), head).toBeNull();
    }
  });

  test("assignments only, or only shell keywords and builtins: code or prose, not a command", () => {
    for (const block of ["API_URL=https://x\nDEBUG=true", "let x = 1", "type Foo = string", "set up the project", "type your name", "export X=1", "cd /tmp"]) {
      const b = shellBlock(block);
      expect(b === null ? null : commandsToLookUp(b.heads, b.lines), block).toBeNull();
    }
  });

  test("builtins alone are shell when the block uses shell's own syntax", () => {
    const b = shellBlock("cd /tmp && pwd")!;
    expect(commandsToLookUp(b.heads, b.lines)).toEqual([]);
  });

  test("a one-line sentence starting with a command that is also a word is prose", () => {
    for (const block of ["make sure the tests pass", "open the app", "say hello to the user", "find the file"]) {
      const b = shellBlock(block)!;
      expect(commandsToLookUp(b.heads, b.lines), block).toBeNull();
    }
    for (const [block, names] of [
      ["make test", ["make"]],
      ["make up", ["make"]],
      ["open README.md", ["open"]],
      ["touch a", ["touch"]],
      ["make sure\nmake test", ["make"]],
    ] as const) {
      const b = shellBlock(block)!;
      expect(commandsToLookUp(b.heads, b.lines), block).toEqual(names);
    }
  });
});

describe("commandLines: redirections in labeled shell fences", () => {
  test("`2>&1`, `&>` and `>|` keep the block's lines and its open/complete result", () => {
    for (const block of [
      "make 2>&1 | tee log",
      "make 2>&1 | while read l; do echo $l; done",
      "make &>log\nif true; then echo ok; fi",
      "echo hi >|out",
      "cmd 2>&1 | grep x\nfor f in a; do echo $f; done",
    ]) {
      expect(commandLines(block), block).toEqual(block.split("\n"));
    }
    for (const block of ["make 2>&1 &&", "make 2>&1 | while read l; do", "cmd 2>&1 |"]) {
      expect(commandLines(block), block).toBeNull();
    }
  });
});
