import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge that knows the theme's type scale (`text-ui-*`, styles.css): without it a
 * `text-ui-md` is read as a colour and dropped beside `text-text` in the same `cn` call.
 */
const twMerge = extendTailwindMerge({
  extend: { classGroups: { "font-size": [{ text: [{ ui: ["xs", "sm", "base", "md", "lg", "title"] }] }] } },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
