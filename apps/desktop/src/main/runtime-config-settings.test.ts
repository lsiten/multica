// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BrowserWindow } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_RUNTIME_CONFIG } from "../shared/runtime-config";
import { setupRuntimeConfigSettings } from "./runtime-config-settings";

const mocks = vi.hoisted(() => ({
  home: "",
  pick: vi.fn(),
  quit: vi.fn(),
  relaunch: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  events: new Map<string, () => void>(),
}));
vi.mock("electron", () => ({
  app: {
    getPath: () => mocks.home,
    quit: mocks.quit,
    relaunch: mocks.relaunch,
    once: (key: string, listener: () => void) => mocks.events.set(key, listener),
    off: (key: string) => mocks.events.delete(key),
  },
  dialog: { showOpenDialog: mocks.pick },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
  ipcMain: {
    handle: (key: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(key, handler),
    on: (key: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(key, handler),
  },
}));

it("only persists user-selected icons from a trusted window, keeping restart cancellable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "multica-config-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  mocks.home = dir;
  const event = { returnValue: undefined };
  const window = {} as BrowserWindow;
  const apply = vi.fn();
  const cancel = setupRuntimeConfigSettings(
    { ok: true, config: DEFAULT_RUNTIME_CONFIG },
    (source) => (source === event ? window : null),
    apply,
  );
  const invoke = async (action: string, ...args: unknown[]) =>
    mocks.handlers.get("runtime-config:" + action)!(...args);
  const path = join(mocks.home, "brand.png");
  await writeFile(path, "fixture");
  const config = { ...DEFAULT_RUNTIME_CONFIG, iconPath: path };
  await expect(invoke("save", {}, config)).rejects.toThrow("Invalid settings window");
  await expect(invoke("save", event, config)).rejects.toThrow("Invalid application icon");
  await expect(invoke("save", event, { ...config, apiUrl: "invalid" })).rejects.toThrow();
  expect(apply).not.toHaveBeenCalled();
  mocks.pick.mockResolvedValue({ filePaths: [path] });
  expect(await invoke("pick-icon", event)).toEqual(path);
  const saved = await invoke("save", event, config);
  expect(apply).toHaveBeenCalledWith(saved);
  expect(saved).not.toEqual(config);
  expect(JSON.parse(await readFile(join(mocks.home, ".multica/desktop.json"), "utf8"))).toEqual(saved);
  await invoke("settings-get", event);
  expect(event.returnValue).toEqual({ ok: true, config: saved });
  await invoke("restart", event);
  expect(mocks.quit).toHaveBeenCalledOnce();
  cancel();
  expect(mocks.events.has("will-quit")).toBe(false);
  expect(mocks.relaunch).not.toHaveBeenCalled();
});
