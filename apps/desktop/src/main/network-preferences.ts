import { app, BrowserWindow, ipcMain, session } from "electron";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  effectiveProxyMode, networkProcesses,
  type BrowserNetworkScope, type DesktopNetworkCheck, type MirrorNetworkResponse, type NetworkPreferences, type ProxyRoute,
} from "../shared/network-preferences";
import { isTrustedRendererURL } from "./navigation-guard";

const browserScopes = ["desktop", "mirror-viewer"] as const;
const preferenceScopes = [...networkProcesses, "mirror-viewer"] as const;
const mirrorHeaders = new Set([
  "authorization", "content-type", "x-request-id", "x-workspace-id", "x-workspace-slug",
  "x-client-platform", "x-client-version", "x-client-os", "x-csrf-token",
]);
let preferences: NetworkPreferences = { bypassAll: false, modes: {} };

function parsePreferences(input: unknown): NetworkPreferences {
  if (input === "direct" || input === "system") return { bypassAll: false, modes: { desktop: input } };
  if (!input || typeof input !== "object" || !("bypassAll" in input) ||
      typeof input.bypassAll !== "boolean" || !("modes" in input) || !input.modes || typeof input.modes !== "object")
    throw new TypeError("Invalid network preferences");
  const modes = Object.fromEntries(Object.entries(input.modes).filter(([key, value]) =>
    preferenceScopes.some((process) => process === key) && (value === "direct" || value === "system")));
  return { bypassAll: input.bypassAll, modes };
}

async function persist(path: string, value: NetworkPreferences) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function saveRuntimeNetworkPreferences(profileDirectory: string) {
  await persist(join(profileDirectory, "network-proxy.json"), preferences);
}

async function resolveRoute(network: Electron.Session, url: string, signal: AbortSignal): Promise<ProxyRoute> {
  // PAC evaluation can outlast the connection probe.
  const deadline = Promise.withResolvers<ProxyRoute>();
  const abort = () => deadline.resolve("unknown");
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([
      deadline.promise,
      network.resolveProxy(url).then((value): ProxyRoute => {
        const primary = value.split(";")[0]?.trim();
        if (!primary) return "unknown";
        return primary === "DIRECT" ? "direct" : "proxy";
      }, (): ProxyRoute => "unknown"),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function probeConnection(network: Electron.Session, url: string, signal: AbortSignal) {
  const start = performance.now();
  let status: number | null = null;
  try {
    const response = await network.fetch(url, {
      signal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    // A request failure can still have a known proxy route.
  }
  return { status, elapsedMs: Math.round(performance.now() - start) };
}

export async function setupNetworkPreferences(apiUrl: string | undefined, rendererURL: string, desktop = session.defaultSession) {
  const path = join(app.getPath("userData"), "network-proxy-mode");
  const sessions: Record<BrowserNetworkScope, Electron.Session> = {
    desktop,
    "mirror-viewer": session.fromPartition("mirror-network"),
  };
  const systemNetwork = session.fromPartition("system-proxy-diagnostics");
  const systemNetworkReady = systemNetwork.setProxy({ mode: "system" }).then(() => true, () => false);
  const apiBase = apiUrl?.replace(/\/+$/, "");
  try {
    const saved = await readFile(path, "utf8");
    const restored = parsePreferences(saved === "direct" || saved === "system" ? saved : JSON.parse(saved));
    for (const scope of browserScopes)
      await sessions[scope].setProxy({ mode: effectiveProxyMode(restored, scope) });
    preferences = restored;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      console.warn("Unable to restore network preferences", error);
  }

  const isTrusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    const frame = event.senderFrame;
    return frame && frame === event.sender.mainFrame && BrowserWindow.fromWebContents(event.sender) &&
      isTrustedRendererURL(frame.url, rendererURL);
  };
  const requireRenderer = (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrusted(event)) throw new Error("Untrusted network settings sender");
  };

  ipcMain.handle("network:read", (event) => {
    requireRenderer(event);
    return preferences;
  });
  let changing = false;
  ipcMain.handle("network:set", async (event, change: unknown): Promise<NetworkPreferences> => {
    requireRenderer(event);
    if (changing) throw new Error("A proxy change is already in progress");
    if (!change || typeof change !== "object") throw new TypeError("Invalid network preference change");
    let next: NetworkPreferences;
    if ("bypassAll" in change && typeof change.bypassAll === "boolean") {
      next = { ...preferences, bypassAll: change.bypassAll };
    } else if ("process" in change && "mode" in change && (change.mode === "system" || change.mode === "direct")) {
      const process = preferenceScopes.find((key) => key === change.process);
      if (!process) throw new TypeError("Invalid network process");
      next = { ...preferences, modes: { ...preferences.modes, [process]: change.mode } };
    } else {
      throw new TypeError("Invalid network preference change");
    }

    const affected = browserScopes.filter((scope) => effectiveProxyMode(preferences, scope) !== effectiveProxyMode(next, scope));
    changing = true;
    try {
      try {
        for (const scope of affected) {
          await sessions[scope].setProxy({ mode: effectiveProxyMode(next, scope) });
          await sessions[scope].closeAllConnections();
        }
        await persist(path, next);
      } catch (error) {
        await Promise.allSettled(affected.map(async (scope) => {
          await sessions[scope].setProxy({ mode: effectiveProxyMode(preferences, scope) });
          await sessions[scope].closeAllConnections();
        }));
        throw error;
      }
      preferences = next;
      for (const window of BrowserWindow.getAllWindows()) {
        const contents = window.webContents;
        if (!contents.isDestroyed() && isTrustedRendererURL(contents.getURL(), rendererURL))
          contents.send("network:changed", preferences);
      }
      return preferences;
    } finally {
      changing = false;
    }
  });

  const systemNetworkAvailable = await systemNetworkReady;
  ipcMain.handle("network:check", async (event, requested: unknown): Promise<DesktopNetworkCheck> => {
    requireRenderer(event);
    const scope = browserScopes.find((value) => value === requested);
    if (!scope) throw new TypeError("Invalid network scope");
    if (!apiBase) return { systemRoute: "unknown", route: "unknown", status: null, elapsedMs: 0 };
    const network = sessions[scope];
    const url = apiBase + "/api/config";
    const signal = AbortSignal.timeout(5_000);
    const [systemRoute, route, probe] = await Promise.all([
      systemNetworkAvailable ? resolveRoute(systemNetwork, url, signal) : Promise.resolve<ProxyRoute>("unknown"),
      resolveRoute(network, url, signal),
      probeConnection(network, url, signal),
    ]);
    return { systemRoute, route, ...probe };
  });

  const requests = new Map<string, AbortController>();
  ipcMain.on("network:mirror-abort", (event, id: unknown) => {
    if (isTrusted(event) && typeof id === "string") requests.get(`${event.sender.id}:${id}`)?.abort();
  });
  ipcMain.handle("network:mirror-fetch", async (event, request: unknown): Promise<MirrorNetworkResponse> => {
    requireRenderer(event);
    if (!apiBase || !request || typeof request !== "object" ||
        !("id" in request) || typeof request.id !== "string" || !/^[a-f0-9-]{36}$/.test(request.id) ||
        !("url" in request) || typeof request.url !== "string" || !request.url.startsWith(apiBase) ||
        !/^\/api\/runtimes\/[A-Za-z0-9_-]+\/(?:mirror|agent-desktop)(?:\/[A-Za-z0-9_-]+)*(?:\?[^#]*)?$/.test(request.url.slice(apiBase.length)) ||
        !("method" in request) || (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") ||
        !("headers" in request) || !request.headers || typeof request.headers !== "object" ||
        ("body" in request && request.body !== undefined &&
          (typeof request.body !== "string" || request.body.length > 4_000_000)))
      throw new TypeError("Invalid mirror request");

    const key = `${event.sender.id}:${request.id}`;
    if (requests.has(key)) throw new TypeError("Duplicate mirror request");
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (mirrorHeaders.has(name) && typeof value === "string") headers.set(name, value);
    const controller = new AbortController();
    requests.set(key, controller);
    try {
      const response = await sessions["mirror-viewer"].fetch(request.url, {
        method: request.method,
        headers,
        body: "body" in request && typeof request.body === "string" ? request.body : undefined,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      });
      return {
        status: response.status,
        statusText: response.statusText,
        retryAfter: response.headers.get("Retry-After"),
        body: response.body ? await response.text() : null,
      };
    } finally {
      requests.delete(key);
    }
  });
}
