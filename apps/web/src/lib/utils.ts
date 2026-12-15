import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge that knows the theme's type scale (`text-ui-*`, styles.css): without it a
 * `text-ui-md` is read as a colour and dropped beside `text-text` in the same `cn` call. It also
 * knows the icon sizes (`size-icon-*`).
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
<<<<<<< HEAD
      "font-size": [{ text: [{ ui: ["xs", "sm", "base", "md", "lg", "title", "page", "headline", "reading", "display"] }] }],
=======
      "font-size": [{ text: [{ ui: ["xs", "sm", "base", "md", "lg", "dialog", "title", "headline", "page", "tile", "display"] }] }],
>>>>>>> 4792e9b8b10b46fd0a252eee3b21f6742cb3bb5c
      // The icon sizes (`size-icon-*`): a caller's `size-3` replaces `Icon`'s `size-icon-md`.
      size: [{ size: [{ icon: ["sm", "md", "lg"] }] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
