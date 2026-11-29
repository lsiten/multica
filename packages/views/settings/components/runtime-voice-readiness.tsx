"use client";

import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../i18n";

export function RuntimeVoiceReadiness({ workspaceId, runtimeId, online }: {
  readonly workspaceId: string;
  readonly runtimeId: string;
  readonly online: boolean;
}) {
  const { t } = useT("settings");
  const status = useQuery({
    queryKey: ["workspaces", workspaceId, "runtime-environments", runtimeId, "voice-status"],
    queryFn: ({ signal }) => api.getRuntimeVoiceStatus(workspaceId, runtimeId, signal),
    retry: false,
    enabled: online,
    refetchInterval: (query) => {
      const phase = query.state.data?.phase;
      return phase === "downloading" || phase === "loading" || phase === "busy" ? 4000 : false;
    },
  });
  const phase = !online ? "offline" : status.isError ? "unavailable" : status.data?.phase;
  return <section className="space-y-2 rounded-lg border p-3" aria-busy={status.isFetching}>
    <h3 className="text-body font-medium">{t(($) => $.voice_readiness.title)}</h3>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span role="status" className="text-caption text-muted-foreground">
        {phase ? t(($) => $.voice_readiness.status[phase]) : t(($) => $.sandbox_testing.detecting)}
        {phase === "downloading" && status.data?.percent !== undefined ? ` · ${status.data.percent}%` : ""}
      </span>
      <Button variant="outline" size="xs" disabled={!online || status.isFetching} onClick={() => { void status.refetch(); }}>
        {t(($) => $.voice_readiness.recheck)}
      </Button>
    </div>
    {phase === "unconfigured" && <p className="text-caption text-muted-foreground">{t(($) => $.voice_readiness.configure)}</p>}
  </section>;
}
