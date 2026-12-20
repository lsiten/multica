import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { isRuntimeUsableForUser } from "@multica/core/runtimes/access";
import { useWorkspaceAccess } from "./workspace-access";
import { runtimeListOptions } from "./runtimes";

export function useRuntimeAccess() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, userId, slug, member, loading } = useWorkspaceAccess();
  const catalog = useQuery({ ...runtimeListOptions(ws), enabled: member, refetchInterval: 15000 });
  const host =
    member && !catalog.isError
      ? catalog.data?.find((item) => item.id === id && item.workspace_id === ws)
      : undefined;
  const owned = !!host && !!userId && host.owner_id === userId && host.runtime_mode === "local";
  const online = !!host && host.status === "online" && !!host.daemon_id;
  const usable = !!host && !!userId && isRuntimeUsableForUser(host, userId);
  const capabilities = host?.metadata.capabilities;
  const supports = (name: string) => Array.isArray(capabilities) && capabilities.includes(name);
  return {
    ws,
    id,
    slug,
    userId,
    host,
    owned,
    online,
    usable,
    supports,
    member,
    loading: loading || catalog.isLoading,
    refresh: catalog.refetch,
  };
}
