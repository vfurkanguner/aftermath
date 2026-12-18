import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { copyText } from "./git-row-menu";

/** A pull request's or issue's "…" items (`GitRowMenu`): open it on GitHub, copy its link. */
export function GitHubItems({ url }: { readonly url: string }) {
  if (url === "") return null;
  return (
    <>
      <DropdownMenuItem asChild>
        <a href={url} target="_blank" rel="noreferrer">
          <Icon name="external" size="sm" />
          Open on GitHub
        </a>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => copyText(url)}>
        <Icon name="link" size="sm" />
        Copy link
      </DropdownMenuItem>
    </>
  );
}
