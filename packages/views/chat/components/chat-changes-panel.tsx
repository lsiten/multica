"use client";

import { GitChangesPanel, type GitChangesRequest } from "../../issues/components/git-changes-panel";
import { GitHandoffLauncher, type GitHandoffDirectory } from "./git-handoff-dialog";

export function ChatChangesPanel({ request, handoffSource }: {
  readonly request: GitChangesRequest;
  readonly handoffSource?: GitHandoffDirectory;
  readonly onChanged: () => void;
  readonly onInvalidBinding: () => void;
}) {
  return <GitChangesPanel request={request} initialScope="uncommitted" compact renderCommitAction={(path, sha) =>
    handoffSource?.path === path && handoffSource.resourceId === request.project_resource_id && handoffSource.runtimeId === request.runtime_id
      ? <GitHandoffLauncher wsId={request.workspace_id} source={handoffSource} head={sha} />
      : null
  } />;
}
