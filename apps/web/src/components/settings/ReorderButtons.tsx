import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ReorderButtons({
  name,
  canMoveUp,
  canMoveDown,
  onMove,
}: {
  readonly name: string;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMove: (direction: -1 | 1) => void;
}) {
  const gt = useGT();
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={!canMoveUp}
            onClick={() => onMove(-1)}
            aria-label={gt`Move ${{ name }} up`}
          />
        }
        label={gt`Move up`}
      >
        <ArrowUpIcon />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={!canMoveDown}
            onClick={() => onMove(1)}
            aria-label={gt`Move ${{ name }} down`}
          />
        }
        label={gt`Move down`}
      >
        <ArrowDownIcon />
      </SharedTooltipTrigger>
    </>
  );
}
