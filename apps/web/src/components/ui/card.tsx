import * as React from "react";
import { cn } from "@/lib/utils";

/*
 * A card: one bounded thing (a board card, an approval, a plan). Header, body and footer share
 * one inset (`p-4`, 16 px) and one gap (`gap-3`, 12 px). Not a page section: that is `Section`.
 */

function Card({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card"
      className={cn("flex flex-col rounded-xl border border-border bg-surface text-text", className)}
      {...props}
    />
  );
}

/** Title, description and optional trailing actions (`CardAction`). */
function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-header" className={cn("flex items-start gap-3 px-4 pt-4", className)} {...props} />;
}

function CardTitle({ className, ...props }: React.ComponentProps<"h3">) {
  return <h3 data-slot="card-title" className={cn("text-ui-md font-semibold text-text", className)} {...props} />;
}

function CardDescription({ className, ...props }: React.ComponentProps<"p">) {
  return <p data-slot="card-description" className={cn("text-ui-sm text-text-muted", className)} {...props} />;
}

/** Trailing actions of a header, pushed to the end. */
function CardAction({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-action" className={cn("ml-auto flex shrink-0 items-center gap-2", className)} {...props} />;
}

function CardBody({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-body" className={cn("flex flex-col gap-3 p-4 text-ui-base", className)} {...props} />;
}

/** Actions of the card, at the end, above a hairline. */
function CardFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn("flex items-center justify-end gap-2 border-t border-border px-4 py-3", className)}
      {...props}
    />
  );
}

export { Card, CardAction, CardBody, CardDescription, CardFooter, CardHeader, CardTitle };
