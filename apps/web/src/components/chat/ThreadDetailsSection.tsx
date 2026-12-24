import { ChevronDownIcon } from "lucide-react";
import { useId, useState, type ComponentProps, type ReactNode } from "react";

import { cn } from "../../lib/utils";

export function ThreadDetailsSection({
  headingId,
  title,
  actions,
  separated = true,
  children,
  ...props
}: Omit<ComponentProps<"section">, "className" | "style" | "title" | "aria-labelledby"> & {
  headingId: string;
  title: string;
  actions?: ReactNode;
  separated?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  return (
    <section
      {...props}
      aria-labelledby={headingId}
      className={cn(
        "px-2 pt-2 pb-2.5 has-[>div:last-child:empty]:hidden",
        separated && "border-border/65 [section:not(:has(>div:last-child:empty))~&]:border-t",
      )}
    >
      <div
        className={cn(
          "flex min-h-8 min-w-0 items-center justify-between gap-2 px-2.5",
          expanded && "mb-1",
        )}
      >
        <h3
          id={headingId}
          className="min-w-0 flex-1 text-2xs font-medium text-muted-foreground select-none"
        >
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((value) => !value)}
            className="flex h-8 w-full cursor-pointer items-center gap-1 rounded-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0", !expanded && "-rotate-90 rtl:rotate-90")}
            />
            <span className="truncate">{title}</span>
          </button>
        </h3>
        {expanded && actions ? (
          <div className="flex shrink-0 items-center gap-1">{actions}</div>
        ) : null}
      </div>
      <div id={bodyId} hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}
