import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { copyText } from "./git-row-menu";
import { openOn } from "./place-words";

/** A pull request's or issue's "…" items (`GitRowMenu`): open it where it lives, copy its link. */
export function PageItems({ url }: { readonly url: string }) {
  if (url === "") return null;
  return (
    <>
      <DropdownMenuItem asChild>
        <a href={url} target="_blank" rel="noreferrer">
          <Icon name="external" size="sm" />
          {openOn(url)}
        </a>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => copyText(url)}>
        <Icon name="link" size="sm" />
        Copy link
      </DropdownMenuItem>
    </>
  );
}
