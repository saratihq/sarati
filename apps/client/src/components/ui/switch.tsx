import * as React from "react";
import { Switch as SwitchPrimitive } from "radix-ui";

import { cn } from "@/lib/utils";

/** An on/off setting that takes effect when pressed, named by its `<label htmlFor>`. While `pending` it takes no press and keeps focus. */
export function Switch({
  checked,
  onCheckedChange,
  pending = false,
  className,
  ...props
}: Omit<React.ComponentProps<typeof SwitchPrimitive.Root>, "defaultChecked" | "disabled"> & { checked: boolean; pending?: boolean }) {
  return (
    <SwitchPrimitive.Root
      checked={checked}
      onCheckedChange={pending ? undefined : onCheckedChange}
      className={cn(
        // The ::before makes the 20 px track a 24 px target; the border shows only under forced colors, which drop the fills.
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0 transition-colors before:absolute before:inset-x-0 before:-inset-y-[3px] before:content-[''] data-[state=checked]:bg-[var(--orchestr-ai)] data-[state=unchecked]:bg-[var(--orchestr-ink-subtle)] aria-disabled:cursor-wait motion-reduce:transition-none",
        className,
      )}
      {...props}
      {...(pending && { "aria-disabled": true, "aria-busy": true })}
    >
      <SwitchPrimitive.Thumb className="pointer-events-none block size-4 translate-x-px rounded-full bg-white transition-transform data-[state=checked]:translate-x-[17px] motion-reduce:transition-none forced-colors:bg-[ButtonText]" />
    </SwitchPrimitive.Root>
  );
}
