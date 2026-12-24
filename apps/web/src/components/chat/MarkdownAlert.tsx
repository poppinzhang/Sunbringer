import { msg, useMessages } from "gt-react";
import {
  InfoIcon,
  LightbulbIcon,
  MessageSquareWarningIcon,
  OctagonAlertIcon,
  StarIcon,
  TriangleAlertIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";

interface MarkdownAlertPresentation {
  readonly label: string;
  readonly Icon: typeof InfoIcon;
  /** Important, because a quote that becomes an alert already has a border colour. */
  readonly borderClassName: string;
  readonly titleClassName: string;
}

const PRESENTATIONS: Readonly<Record<string, MarkdownAlertPresentation>> = {
  insight: {
    label: msg("Insight"),
    Icon: StarIcon,
    borderClassName: "border-info!",
    titleClassName: "text-info",
  },
  note: {
    label: msg("Note"),
    Icon: InfoIcon,
    borderClassName: "border-blue-500/70!",
    titleClassName: "text-blue-600 dark:text-blue-400",
  },
  tip: {
    label: msg("Tip"),
    Icon: LightbulbIcon,
    borderClassName: "border-emerald-500/70!",
    titleClassName: "text-emerald-600 dark:text-emerald-400",
  },
  important: {
    label: msg("Important"),
    Icon: MessageSquareWarningIcon,
    borderClassName: "border-purple-500/70!",
    titleClassName: "text-purple-600 dark:text-purple-400",
  },
  warning: {
    label: msg("Warning"),
    Icon: TriangleAlertIcon,
    borderClassName: "border-amber-500/70!",
    titleClassName: "text-amber-600 dark:text-amber-500",
  },
  caution: {
    label: msg("Caution"),
    Icon: OctagonAlertIcon,
    borderClassName: "border-red-500/70!",
    titleClassName: "text-red-600 dark:text-red-400",
  },
};

/** The border colour of a GitHub alert, or undefined when `kind` names none. */
export const markdownAlertBorder = (kind: string): string | undefined =>
  PRESENTATIONS[kind]?.borderClassName;

export function MarkdownAlertTitle({ kind }: { readonly kind: string }) {
  const m = useMessages();
  const alert = PRESENTATIONS[kind];
  if (!alert) return null;
  return (
    <p
      data-thread-find-ignore="true"
      data-markdown-alert-label=""
      className={cn("flex items-center gap-1.5 font-medium", alert.titleClassName)}
    >
      <alert.Icon aria-hidden className="size-3.5 shrink-0" />
      {m(alert.label)}
    </p>
  );
}
