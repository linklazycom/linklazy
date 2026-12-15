import { cn } from "@/lib/utils";
import { forwardRef, type ButtonHTMLAttributes } from "react";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost";
  size?: "sm" | "md" | "lg";
}

const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "primary", size = "md", ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={cn(
          "inline-flex items-center justify-center rounded-chip font-medium transition-colors",
          // No focus-visible:outline-none here: it overrode the global
          // keyboard-focus outline in app/globals.css for every button.
          "disabled:pointer-events-none disabled:opacity-50",
          variant === "primary" &&
            "bg-brand-gradient text-white shadow-sm hover:opacity-90",
          variant === "secondary" &&
            "border border-line bg-white text-ink hover:bg-paper",
          variant === "ghost" && "text-ink hover:bg-line/40",
          size === "sm" && "h-8 px-3 text-sm",
          size === "md" && "h-10 px-4 text-sm",
          size === "lg" && "h-12 px-6 text-base",
          className
        )}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export { Button };
