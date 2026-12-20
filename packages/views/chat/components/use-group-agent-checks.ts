import { useQueries } from "@tanstack/react-query";
import { canJoinChatContext } from "@multica/core/chat/execution-scope";
import { chatExecutionScopeOptions } from "@multica/core/chat/queries";
import type { Agent } from "@multica/core/types";

export function useGroupAgentChecks(
  workspaceId: string,
  accountId: string,
  invited: Agent[],
  scope: {
    projectId?: string | null;
    squadId?: string | null;
  },
) {
  const checks = useQueries({
    queries: invited.map((agent) => chatExecutionScopeOptions(workspaceId, accountId, agent.id)),
  });
  const unavailable = invited.filter((_, index) => {
    const data = checks[index]?.data;
    return data && !canJoinChatContext(data, scope);
  });
  return {
    unavailable,
    requiresProject: !!unavailable.length && !scope.projectId && !scope.squadId,
    failed: checks.some((check) => check.isError),
    blocked: !!unavailable.length || checks.some((check) => !check.isSuccess),
    retry: () => {
      for (const check of checks) if (check.isError) void check.refetch();
    },
  };
}
