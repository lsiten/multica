export type DesktopProxyMode = "system" | "direct";

export const networkProcesses = ["desktop", "daemon", "ai", "mirror", "application", "environment", "gateway"] as const;
export type NetworkProcess = (typeof networkProcesses)[number] | "mirror-viewer";
export type BrowserNetworkScope = "desktop" | "mirror-viewer";

export interface NetworkPreferences {
  readonly bypassAll: boolean;
  readonly modes: Readonly<Partial<Record<NetworkProcess, DesktopProxyMode>>>;
}

export type NetworkPreferenceChange =
  | { readonly bypassAll: boolean }
  | { readonly process: NetworkProcess; readonly mode: DesktopProxyMode };

export function effectiveProxyMode(preferences: NetworkPreferences, process: NetworkProcess): DesktopProxyMode {
  return preferences.bypassAll ? "direct" : preferences.modes[process] ?? "system";
}

export type ProxyRoute = "proxy" | "direct" | "unknown";

export interface DesktopNetworkCheck {
  readonly systemRoute: ProxyRoute;
  readonly route: ProxyRoute;
  readonly status: number | null;
  readonly elapsedMs: number;
}

export interface MirrorNetworkRequest {
  readonly id: string;
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export interface MirrorNetworkResponse {
  readonly status: number;
  readonly statusText: string;
  readonly retryAfter: string | null;
  readonly body: string | null;
}

export interface DesktopNetworkAPI {
  readonly read: () => Promise<NetworkPreferences>;
  readonly set: (change: NetworkPreferenceChange) => Promise<NetworkPreferences>;
  readonly check: (scope: BrowserNetworkScope) => Promise<DesktopNetworkCheck>;
  readonly onChange: (listener: (value: NetworkPreferences) => void) => () => void;
  readonly fetchMirror: (request: MirrorNetworkRequest) => Promise<MirrorNetworkResponse>;
  readonly abortMirror: (id: string) => void;
}
