// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserWindow, WebContents } from "electron";
import type { MainWindowPreloadAPI, DaemonPreloadAPI } from "../preload/index";
import type { RuntimeMirrorPreloadAPI } from "../preload/runtime-mirror";
import { DEFAULT_RUNTIME_CONFIG } from "../shared/runtime-config";
import { RUNTIME_MIRROR_ARGUMENT, RUNTIME_MIRROR_CHANNEL } from "../shared/runtime-mirror-window";
import { registerRuntimeMirrorIPC } from "./runtime-mirror-ipc";
import { setupRuntimeConfigSettings } from "./runtime-config-settings";
import { registerWorktreeResources } from "./worktree-resource-ipc";

type Handler = (...args: unknown[]) => unknown;
const wire = vi.hoisted(() => ({
  exposed: new Map<string, unknown>(),
  handlers: new Map<string, Handler>(),
  listeners: new Map<string, Handler>(),
  event: {} as { sender?: unknown; senderFrame?: unknown; returnValue?: unknown },
  saved: vi.fn(async (value: unknown) => value),
  quit: vi.fn(),
}));
vi.mock("@electron-toolkit/preload", () => ({ electronAPI: {} }));
vi.mock("./runtime-config-loader", () => ({ saveRuntimeConfig: wire.saved }));
vi.mock("electron", () => ({
  app: { off: vi.fn(), once: vi.fn(), quit: wire.quit },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  nativeImage: {},
  contextBridge: { exposeInMainWorld: (key: string, value: unknown) => wire.exposed.set(key, value) },
  ipcMain: {
    handle: (key: string, handler: Handler) => wire.handlers.set(key, handler),
    on: (key: string, handler: Handler) => wire.listeners.set(key, handler),
  },
  ipcRenderer: {
    on: vi.fn(),
    sendSync: (key: string) => {
      wire.event.returnValue = undefined;
      wire.listeners.get(key)?.(wire.event);
      return wire.event.returnValue;
    },
    send: (key: string, ...args: unknown[]) => wire.listeners.get(key)?.(wire.event, ...args),
    invoke: async (key: string, ...args: unknown[]) => {
      const handler = wire.handlers.get(key);
      if (!handler) throw new Error("Missing main handler " + key);
      return handler(wire.event, ...args);
    },
  },
}));

const initial = { ok: true as const, config: DEFAULT_RUNTIME_CONFIG };
const current = {
  scope: {
    accountId: "account",
    workspaceId: "ws",
    runtimeId: "runtime",
    backendIdentity: "https://example.test",
  },
  title: "Test screen",
};
const contents = Object.assign(new EventEmitter(), {
  mainFrame: {},
  setIgnoreMenuShortcuts: vi.fn(),
  isDestroyed: () => false,
});
const main = {} as BrowserWindow;
const trusted = (event: { sender: WebContents }) => event.sender === (contents as unknown as WebContents);
const daemon = vi.fn(async (_path: string, _init?: RequestInit) => []);
const mirror = {
  open: vi.fn(async () => true),
  close: vi.fn(() => true),
  move: vi.fn(() => true),
  resize: vi.fn(() => true),
  mediaSourceId: vi.fn(() => "window:5:1"),
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  wire.exposed.clear();
  wire.handlers.clear();
  wire.listeners.clear();
  wire.event = { sender: contents, senderFrame: contents.mainFrame };
  registerWorktreeResources(daemon, trusted);
  registerRuntimeMirrorIPC(mirror, new WeakMap(), trusted);
});
afterEach(() => {
  contents.removeAllListeners();
  vi.unstubAllGlobals();
});

async function boot(floating = false, editable = true) {
  setupRuntimeConfigSettings(initial, (event) => (trusted(event) ? main : null), vi.fn(), editable);
  const argv = ["electron"];
  if (floating)
    argv.push(RUNTIME_MIRROR_ARGUMENT + encodeURIComponent(JSON.stringify({ ...current, generation: 1 })));
  vi.stubGlobal(
    "process",
    Object.create(process, {
      contextIsolated: { value: true },
      argv: { value: argv },
    }),
  );
  await import("../preload/index");
}

it("routes the installed preload's settings and worktree methods to main", async () => {
  await boot();
  const desktop = wire.exposed.get("desktopAPI") as MainWindowPreloadAPI;
  const api = wire.exposed.get("daemonAPI") as DaemonPreloadAPI;
  expect(desktop.runtimeConfig).toEqual(initial);
  expect(desktop.getSavedRuntimeConfig()).toEqual(initial);
  await expect(desktop.pickAppIcon()).resolves.toBeNull();
  const config = { ...DEFAULT_RUNTIME_CONFIG, appName: "Another name" };
  await desktop.saveRuntimeConfig(config);
  expect(desktop.getSavedRuntimeConfig()).toEqual({ ok: true, config });
  expect(desktop.runtimeConfig).toEqual(initial);
  await desktop.restartApp();
  expect(wire.quit).toHaveBeenCalledOnce();
  const environmentId = "a".repeat(64);
  const revision = "b".repeat(64);
  await api.previewWorktreeCaches("ws");
  await api.cleanWorktreeCaches([{ environmentId, revision }], "ws");
  await api.listEnvironmentArchives("ws");
  await api.environmentArchiveOperation({ action: "restore", archiveId: revision, workspaceId: "ws" });
  expect(daemon.mock.calls.map(([path]) => path)).toEqual([
    "/worktrees",
    "/worktrees",
    "/worktrees/archives?workspace_id=ws",
    "/worktrees/archives",
  ]);
  expect(await desktop.openRuntimeMirror(current)).toBe(true);
  expect(mirror.open).toHaveBeenCalledWith(wire.event, current);
  desktop.setMirrorKeyboardCapture(true);
  desktop.setMirrorKeyboardCapture(true);
  expect(contents.setIgnoreMenuShortcuts).toHaveBeenCalledExactlyOnceWith(true);
  contents.emit("blur");
  expect(contents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
  wire.event = { sender: {}, senderFrame: {} };
  await expect(api.previewWorktreeCaches("ws")).rejects.toThrow("Invalid worktree");
  await expect(desktop.saveRuntimeConfig(config)).rejects.toThrow("Invalid settings");
  expect(daemon).toHaveBeenCalledTimes(4);
});

it("keeps startup configuration readable in development without exposing persistence handlers", async () => {
  await boot(false, false);
  const desktop = wire.exposed.get("desktopAPI") as MainWindowPreloadAPI;
  expect(desktop.runtimeConfig).toEqual(initial);
  expect(wire.handlers.has("runtime-config:save")).toBe(false);
});

it("exposes only scoped mirror controls to a floating window", async () => {
  await boot(true);
  expect([...wire.exposed.keys()]).toEqual(["runtimeMirrorAPI"]);
  const api = wire.exposed.get("runtimeMirrorAPI") as RuntimeMirrorPreloadAPI;
  expect(api.context?.generation).toBe(1);
  expect(api.runtimeConfig).toEqual(initial.config);
  expect(await api.resize(470)).toBe(true);
  expect(await api.move({ x: 15, y: 20 })).toBe(true);
  expect(await api.getMediaSourceId()).toBe("window:5:1");
  expect(await api.close()).toBe(true);
  expect(mirror.resize).toHaveBeenCalledWith(wire.event, 470);
  expect(mirror.move).toHaveBeenCalledWith(wire.event, { x: 15, y: 20 });
  expect(wire.handlers.get(RUNTIME_MIRROR_CHANNEL)?.(wire.event, "unknown")).toBe(false);
});
