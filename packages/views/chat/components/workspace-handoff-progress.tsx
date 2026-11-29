import type { WorkspaceHandoffStatus } from "@multica/core/types/workspace-handoff";
import { Progress } from "@multica/ui/components/ui/progress";
import { formatBytes } from "../../common/format-bytes";

export function WorkspaceHandoffProgress({ progress, label }: {
  readonly progress: NonNullable<WorkspaceHandoffStatus["progress"]>;
  readonly label: string;
}) {
  return (
    <div className="space-y-1.5">
      <Progress value={Math.floor(100 * progress.received_bytes / progress.total_bytes)} aria-label={label} />
      <p className="text-caption tabular-nums text-muted-foreground">
        {formatBytes(progress.received_bytes)} / {formatBytes(progress.total_bytes)}
      </p>
    </div>
  );
}
