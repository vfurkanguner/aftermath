import { useLayoutEffect, useRef } from "react";
import { swapIn } from "@/motion/small-motion";
import { Icon, type IconProps } from "./icon";

/** An `Icon` whose glyph says a state (copy → check, spinner → check): a new `name` grows in. */
export function SwapIcon(props: IconProps) {
  const { name } = props;
  const ref = useRef<SVGSVGElement>(null);
  const shown = useRef(name);
  useLayoutEffect(() => {
    if (shown.current === name) return;
    shown.current = name;
    swapIn(ref.current);
  }, [name]);
  return <Icon {...props} ref={ref} />;
}
