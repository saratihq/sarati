import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";

import { cn } from "@/lib/utils";

// THE button: one implementation, variants not forks — `ai` is the brand blue: AI touchpoints and a screen's hero action.
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[10px] text-sm font-medium cursor-pointer transition-all duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 data-pending:cursor-wait data-pending:active:scale-100 data-disabled:cursor-not-allowed data-disabled:active:scale-100 forced-colors:held:text-[color:GrayText] forced-colors:held:border-[color:GrayText] [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-[var(--orchestr-action)] text-[var(--orchestr-surface)] font-semibold not-data-pending:not-data-disabled:hover:bg-[var(--orchestr-action-hover)] held:bg-[color:var(--orchestr-action)]/50",
        secondary:
          "bg-[var(--orchestr-surface-raised)] text-[var(--orchestr-ink)] border border-[var(--orchestr-line)] not-data-pending:not-data-disabled:hover:border-[var(--orchestr-line-strong)] held:bg-[color:var(--orchestr-surface-raised)]/50 held:text-[color:var(--orchestr-ink)]/50 held:border-[color:var(--orchestr-line)]/50",
        ghost:
          "bg-transparent text-[var(--orchestr-ink-muted)] not-data-pending:not-data-disabled:hover:bg-[var(--orchestr-accent-tint)] not-data-pending:not-data-disabled:hover:text-[var(--orchestr-ink)] held:text-[color:var(--orchestr-ink-muted)]/50",
        destructive:
          "bg-[var(--orchestr-danger-tint)] text-[var(--orchestr-danger)] not-data-pending:not-data-disabled:hover:bg-[color-mix(in_srgb,var(--orchestr-danger)_18%,transparent)] not-data-pending:not-data-disabled:hover:text-[color-mix(in_srgb,var(--orchestr-danger)_80%,var(--orchestr-ink-strong))] held:bg-[color:var(--orchestr-danger-tint)]/50 held:text-[color:var(--orchestr-danger)]/50",
        success:
          "bg-[var(--orchestr-success-tint)] text-[var(--orchestr-success)] not-data-pending:not-data-disabled:hover:bg-[color-mix(in_srgb,var(--orchestr-success)_18%,transparent)] not-data-pending:not-data-disabled:hover:text-[color-mix(in_srgb,var(--orchestr-success)_80%,var(--orchestr-ink-strong))] held:bg-[color:var(--orchestr-success-tint)]/50 held:text-[color:var(--orchestr-success)]/50",
        destructiveSolid:
          "bg-[var(--orchestr-danger)] text-[var(--orchestr-surface)] font-semibold not-data-pending:not-data-disabled:hover:bg-[color:var(--orchestr-danger)]/90 held:bg-[color:var(--orchestr-danger)]/50",
        ai: "bg-[var(--orchestr-ai-fill)] text-white not-data-pending:not-data-disabled:hover:bg-[var(--orchestr-ai-fill-hover)] held:bg-[color:var(--orchestr-ai-fill)]/50 held:text-[color-mix(in_srgb,white_50%,var(--orchestr-surface))]",
        link: "bg-transparent text-[var(--orchestr-ink)] underline-offset-4 not-data-pending:not-data-disabled:hover:underline p-0 h-auto held:text-[color:var(--orchestr-ink)]/50",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-lg px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 rounded-lg gap-1.5 px-3 text-xs has-[>svg]:px-2.5",
        lg: "h-10 px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  pending = false,
  focusableWhenDisabled = false,
  disabled,
  onClick,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    /** What it started is still running: it takes no press, and unlike `disabled` it keeps focus. */
    pending?: boolean;
    /** `disabled` holds it off but keeps it in the tab order, so focus on it stays. */
    focusableWhenDisabled?: boolean;
  }) {
  const Comp = asChild ? Slot.Root : "button";
  const heldOff = Boolean(disabled) && focusableWhenDisabled;

  return (
    <Comp
      type={asChild ? undefined : "button"}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      disabled={heldOff ? undefined : disabled}
      {...props}
      {...(pending && { "aria-disabled": true, "aria-busy": true, "data-pending": "" })}
      {...(heldOff && !pending && { "aria-disabled": true, "data-disabled": "" })}
      onClick={pending || heldOff ? (e: React.MouseEvent<HTMLButtonElement>) => e.preventDefault() : onClick}
    />
  );
}

export { Button, buttonVariants };
