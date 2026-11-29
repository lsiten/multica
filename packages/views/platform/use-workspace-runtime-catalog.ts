"use client";

import { useQuery } from "@tanstack/react-query";
import { runtimeListOptions } from "@multica/core/runtimes/queries";

export function useWorkspaceRuntimeCatalog(workspaceId: string, enabled: boolean) {
  const catalog = useQuery({
    ...runtimeListOptions(workspaceId),
    enabled,
    refetchInterval: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  return { runtimes: catalog.data, pending: enabled && catalog.isPending };
}
