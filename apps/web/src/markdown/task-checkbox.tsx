import type { ComponentProps } from "react";
import type { ExtraProps } from "streamdown";

const DONE_LABEL = "Completed";
const OPEN_LABEL = "Not completed";

type InputProps = ComponentProps<"input"> & ExtraProps;

/** Streamdown `components.input`: a task-list box is a read-only view, but it still needs a name. */
export function TaskCheckbox({ node: _node, ...props }: InputProps) {
  if (props.type !== "checkbox") return <input {...props} />;
  return <input {...props} aria-label={props.checked === true ? DONE_LABEL : OPEN_LABEL} />;
}
