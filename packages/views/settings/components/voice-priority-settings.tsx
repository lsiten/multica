"use client";

import { ArrowDown, ArrowUp, X } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { IconButton } from "@multica/ui/components/common/icon-button";
import {
  AGENT_VOICE,
  DEVICE_VOICE,
  useVoiceRouting,
  useVoiceSettingsStore,
  voiceHostPhase,
} from "@multica/core/voice";
import { runtimeDisplayLabel } from "@multica/core/runtimes";
import { useT } from "../../i18n";
import { useVoiceRoute, useVoiceWorkspace } from "../../voice/voice-routing";
import { SettingsCard, SettingsSection } from "./settings-layout";

export function VoicePrioritySettings() {
  const { t } = useT("settings");
  const workspace = useVoiceWorkspace();
  const route = useVoiceRoute();
  const setOrder = useVoiceRouting((state) => state.setOrder);
  const language = useVoiceSettingsStore((state) => state.language);
  if (!workspace || !route) return null;
  const { key, order, hosts, desktop } = workspace;
  const labels = new Map(hosts.map((host) => [host.id, runtimeDisplayLabel(host)]));
  labels.set(
    AGENT_VOICE,
    t(($) => $.voice_input.agent_host),
  );
  if (desktop)
    labels.set(
      DEVICE_VOICE,
      t(($) => $.voice_readiness.local),
    );
  const move = (index: number, delta: number) => {
    const next = [...order];
    const [id] = next.splice(index, 1);
    if (id) next.splice(index + delta, 0, id);
    setOrder(key, next);
  };
  return (
    <SettingsSection
      anchor="voice-priority"
      title={t(($) => $.voice_input.priority)}
      description={t(($) => $.voice_input.priority_hint)}
    >
      <SettingsCard>
        <ol className="divide-y divide-surface-border">
          {order.map((id, index) => {
            const host = hosts.find((item) => item.id === id);
            const name = labels.get(id) ?? t(($) => $.voice_readiness.status.unavailable);
            const status = route.statuses.get(id);
            const unsupported =
              language !== "auto" && status?.languages?.length && !status.languages.includes(language);
            const phase = host
              ? (voiceHostPhase(host, language) ?? (unsupported ? "language" : status?.phase))
              : undefined;
            return (
              <li key={id} className="flex min-w-0 items-center gap-2 px-4 py-2">
                <span className="text-caption tabular-nums text-muted-foreground">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate text-body">{name}</span>
                {phase && (
                  <span className="text-caption text-muted-foreground">
                    {phase === "language"
                      ? t(($) => $.voice_input.unsupported_language)
                      : t(($) => $.voice_readiness.status[phase])}
                  </span>
                )}
                <IconButton
                  label={t(($) => $.voice_input.raise_host, { name })}
                  disabled={!index}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUp />
                </IconButton>
                <IconButton
                  label={t(($) => $.voice_input.lower_host, { name })}
                  disabled={index === order.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDown />
                </IconButton>
                <IconButton
                  label={t(($) => $.voice_input.remove_host, { name })}
                  onClick={() =>
                    setOrder(
                      key,
                      order.filter((item) => item !== id),
                    )
                  }
                >
                  <X />
                </IconButton>
              </li>
            );
          })}
        </ol>
        <div className="flex items-center gap-2 px-4 py-3">
          <select
            className="h-8 min-w-0 flex-1 rounded-md border border-surface-border bg-surface-raised px-2 text-body"
            value=""
            aria-label={t(($) => $.voice_input.add_host)}
            onChange={(event) => {
              if (event.target.value) setOrder(key, [...order, event.target.value]);
            }}
          >
            <option value="">{t(($) => $.voice_input.add_host)}</option>
            {Array.from(labels)
              .filter(([id]) => !order.includes(id))
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </select>
          <Button size="sm" variant="outline" onClick={route.refresh}>
            {t(($) => $.voice_readiness.recheck)}
          </Button>
        </div>
      </SettingsCard>
    </SettingsSection>
  );
}
