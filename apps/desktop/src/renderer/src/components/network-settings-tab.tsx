import { useEffect, useState } from "react";
import { Button } from "@multica/ui/components/ui/button";
import { Switch } from "@multica/ui/components/ui/switch";
import { SettingsCard, SettingsRow, SettingsTab } from "@multica/views/settings";
import { useT } from "@multica/views/i18n";
import {
  effectiveProxyMode, networkProcesses, type BrowserNetworkScope, type DesktopProxyMode, type DesktopNetworkCheck, type NetworkPreferences, type NetworkPreferenceChange,
} from "../../../shared/network-preferences";

function useNetworkPreferences() {
  const [preferences, setPreferences] = useState<NetworkPreferences>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let mounted = true;
    let updated = false;
    const unsubscribe = window.desktopAPI.network.onChange((value) => {
      updated = true;
      setPreferences(value);
      setFailed(false);
    });
    void window.desktopAPI.network.read().then(
      (value) => { if (mounted && !updated) setPreferences(value); },
      () => { if (mounted && !updated) setFailed(true); },
    );
    return () => { mounted = false; unsubscribe(); };
  }, []);

  async function save(next: NetworkPreferenceChange) {
    setFailed(false);
    setPending(true);
    try {
      setPreferences(await window.desktopAPI.network.set(next));
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return { preferences, pending, failed, save };
}

function ProxyModeSelector({ label, mode, disabled, onChange }: {
  readonly label: string;
  readonly mode: DesktopProxyMode | undefined;
  readonly disabled: boolean;
  readonly onChange: (mode: DesktopProxyMode) => void;
}) {
  const { t } = useT("settings");
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label={label}>
      <Button variant={mode === "system" ? "secondary" : "outline"} size="sm"
        aria-pressed={mode === "system"} disabled={disabled} onClick={() => onChange("system")}>
        {t(($) => $.desktop.network.system)}
      </Button>
      <Button variant={mode === "direct" ? "secondary" : "outline"} size="sm"
        aria-pressed={mode === "direct"} disabled={disabled} onClick={() => onChange("direct")}>
        {t(($) => $.desktop.network.direct)}
      </Button>
    </div>
  );
}

export function NetworkSettingsTab() {
  const { t } = useT("settings");
  const { preferences, pending, failed, save } = useNetworkPreferences();
  return (
    <SettingsTab title={t(($) => $.desktop.network.title)}>
      <SettingsCard>
        <SettingsRow label={t(($) => $.desktop.network.global)}
          description={t(($) => $.desktop.network.scope)}>
          <Switch
            aria-label={t(($) => $.desktop.network.global)}
            checked={preferences?.bypassAll ?? false}
            disabled={pending || !preferences}
            onCheckedChange={(bypassAll) => void save({ bypassAll })}
          />
        </SettingsRow>
        {networkProcesses.map((process) => {
          const mode = preferences && effectiveProxyMode(preferences, process);
          const label = t(($) => $.desktop.network.processes[process]);
          const disabled = pending || !preferences || preferences.bypassAll;
          return (
            <SettingsRow key={process} label={label}>
              <ProxyModeSelector label={label} mode={mode} disabled={disabled}
                onChange={(mode) => void save({ process, mode })} />
            </SettingsRow>
          );
        })}
        <SettingsRow label={t(($) => $.desktop.network.api_check)}>
          <ServerNetworkCheck key={preferences && effectiveProxyMode(preferences, "desktop")} disabled={pending} />
        </SettingsRow>
      </SettingsCard>
      {failed && <p role="alert" className="text-body text-destructive">{t(($) => $.desktop.network.failed)}</p>}
    </SettingsTab>
  );
}

export function MirrorNetworkSettings() {
  const { t } = useT("settings");
  const { preferences, pending, failed, save } = useNetworkPreferences();
  const mode = preferences && effectiveProxyMode(preferences, "mirror-viewer");
  const label = t(($) => $.desktop.network.mirror_viewer);
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">{label}</h3>
      <p className="text-muted-foreground">{t(($) => $.desktop.network.mirror_scope)}</p>
      <ProxyModeSelector label={label} mode={mode}
        disabled={pending || !preferences || preferences.bypassAll}
        onChange={(mode) => void save({ process: "mirror-viewer", mode })} />
      {preferences?.bypassAll && <p>{t(($) => $.desktop.network.global_active)}</p>}
      {failed && <p role="alert" className="text-destructive">{t(($) => $.desktop.network.failed)}</p>}
      <ServerNetworkCheck key={mode} scope="mirror-viewer" disabled={pending} />
    </section>
  );
}

function ServerNetworkCheck({ scope = "desktop", disabled = false }: {
  readonly scope?: BrowserNetworkScope;
  readonly disabled?: boolean;
}) {
  const { t } = useT("settings");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<DesktopNetworkCheck>();

  async function check() {
    setFailed(false);
    setPending(true);
    try {
      setResult(await window.desktopAPI.network.check(scope));
    } catch {
      setFailed(true);
      setResult(undefined);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button variant="outline" size="sm" aria-busy={pending} disabled={pending || disabled} onClick={() => void check()}>
        {t(($) => $.desktop.network.check)}
      </Button>
      <div role="status" className="space-y-1 text-body text-muted-foreground">
        {result && (
          <>
            <p>
              {result.systemRoute === "proxy" ? t(($) => $.desktop.network.system_proxy)
                : result.systemRoute === "direct" ? t(($) => $.desktop.network.system_direct)
                  : t(($) => $.desktop.network.system_unknown)}
            </p>
            <p>
              {result.route === "proxy" ? t(($) => $.desktop.network.route_proxy)
                : result.route === "direct" ? t(($) => $.desktop.network.route_direct)
                  : t(($) => $.desktop.network.route_unknown)}
              {" · "}
              {result.status === null ? t(($) => $.desktop.network.unreachable) : `HTTP ${result.status} · ${result.elapsedMs} ms`}
            </p>
          </>
        )}
      </div>
      {failed && <p role="alert" className="text-body text-destructive">{t(($) => $.desktop.network.failed)}</p>}
    </div>
  );
}
