import { type ReactNode, type MouseEventHandler } from "react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";

export type VeyraButtonVariant = "primary" | "secondary" | "quiet" | "active";

export interface VeyraButtonProps {
  label: string;
  children?: ReactNode;
  variant?: VeyraButtonVariant;
  type?: "button" | "submit" | "reset";
  onClick?: MouseEventHandler<HTMLButtonElement>;
  isDisabled?: boolean;
  isPressed?: boolean;
  className?: string;
  ariaLabel?: string;
}

/**
 * Isolated wrapper around @astryxdesign/core Button.
 * Enforces Veyra DESIGN.md geometry (5px radius, 40px desktop / 44px touch)
 * and warm-paper semantic variants without leaking Astryx internals to apps.
 */
export function VeyraButton({
  label,
  children,
  variant = "secondary",
  type = "button",
  onClick,
  isDisabled = false,
  isPressed,
  className,
  ariaLabel,
}: VeyraButtonProps) {
  const astryxVariant = variant === "primary" ? "primary" : "secondary";
  const classes = ["veyra-btn", `veyra-btn-${variant}`, className]
    .filter(Boolean)
    .join(" ");

  return (
    <AstryxButton
      label={ariaLabel ?? label}
      variant={astryxVariant}
      size="lg"
      type={type}
      isDisabled={isDisabled}
      {...(onClick ? { onClick } : {})}
      {...(typeof isPressed === "boolean" ? { "aria-pressed": isPressed } : {})}
      className={classes}
    >
      {children ?? label}
    </AstryxButton>
  );
}
