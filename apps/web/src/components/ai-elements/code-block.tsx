"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  type ComponentProps,
  createContext,
  type HTMLAttributes,
  useContext,
  useEffect,
  useState,
} from "react";
import {
  type BundledLanguage,
  bundledLanguages,
  createHighlighter,
  type Highlighter,
  type ShikiTransformer,
} from "shiki/bundle/web";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { SwapIcon } from "@/components/ui/swap-icon";

type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: BundledLanguage;
  showLineNumbers?: boolean;
};

type CodeBlockContextType = {
  code: string;
};

const CodeBlockContext = createContext<CodeBlockContextType>({
  code: "",
});

const lineNumberTransformer: ShikiTransformer = {
  name: "line-numbers",
  line(node, line) {
    node.children.unshift({
      type: "element",
      tagName: "span",
      properties: {
        className: [
          "inline-block",
          "min-w-10",
          "mr-4",
          "text-right",
          "select-none",
          "text-muted-foreground",
        ],
      },
      children: [{ type: "text", value: String(line) }],
    });
  },
};

/** Both colour sets: light themes read the default colours, dark ones `--shiki-dark` (styles.css `.shiki-dual`). */
const THEMES = { light: "github-light", dark: "github-dark" } as const;
const FALLBACK_LANGUAGE = "text";

// The JavaScript regex engine, not the default Oniguruma WASM one: the CSP
// forbids `wasm-unsafe-eval`. Languages load on demand.
let highlighter: Promise<Highlighter> | null = null;
const getHighlighter = (): Promise<Highlighter> => {
  highlighter ??= createHighlighter({
    themes: [THEMES.light, THEMES.dark],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighter;
};

const isBundled = (language: string): language is BundledLanguage =>
  Object.hasOwn(bundledLanguages, language);

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const plainHtml = (code: string): string =>
  `<pre><code>${code.replace(/[&<>]/g, (c) => ESCAPES[c] ?? c)}</code></pre>`;

export async function highlightCode(
  code: string,
  language: BundledLanguage,
  showLineNumbers = false
) {
  const transformers: ShikiTransformer[] = showLineNumbers
    ? [lineNumberTransformer]
    : [];
  const instance = await getHighlighter();
  let lang: string = FALLBACK_LANGUAGE;
  if (isBundled(language)) {
    try {
      await instance.loadLanguage(language);
      lang = language;
    } catch {
      lang = FALLBACK_LANGUAGE;
    }
  }
  return instance.codeToHtml(code, { lang, themes: THEMES, transformers });
}

export const CodeBlock = ({
  code,
  language,
  showLineNumbers = false,
  className,
  children,
  ...props
}: CodeBlockProps) => {
  const [html, setHtml] = useState<string>("");

  useEffect(() => {
    let live = true;
    highlightCode(code, language, showLineNumbers)
      .then((result) => {
        if (live) setHtml(result);
      })
      .catch(() => {
        // Plain monospace text beats an empty block.
        if (live) setHtml(plainHtml(code));
      });
    return () => {
      live = false;
    };
  }, [code, language, showLineNumbers]);

  return (
    <CodeBlockContext.Provider value={{ code }}>
      <div
        className={cn(
          "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
          className
        )}
        {...props}
      >
        <div className="relative">
          <div
            className="shiki-dual overflow-auto [&>pre]:m-0 [&>pre]:bg-background! [&>pre]:p-4 [&>pre]:text-sm [&_code]:font-mono [&_code]:text-sm"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: "this is needed."
            dangerouslySetInnerHTML={{ __html: html }}
          />
          {children && (
            <div className="absolute top-2 right-2 flex items-center gap-2">
              {children}
            </div>
          )}
        </div>
      </div>
    </CodeBlockContext.Provider>
  );
};

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const CodeBlockCopyButton = ({
  onCopy,
  onError,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);
  const { code } = useContext(CodeBlockContext);

  const copyToClipboard = async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }

    try {
      await navigator.clipboard.writeText(code);
      setIsCopied(true);
      onCopy?.();
      setTimeout(() => setIsCopied(false), timeout);
    } catch (error) {
      onError?.(error as Error);
    }
  };

  const glyph = isCopied ? "check" : "copy";

  return (
    <Button
      className={cn("shrink-0", className)}
      onClick={copyToClipboard}
      size="icon"
      variant="ghost"
      {...props}
    >
      {children ?? <SwapIcon name={glyph} size="sm" />}
    </Button>
  );
};
