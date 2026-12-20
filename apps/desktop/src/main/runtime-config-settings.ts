import {
  app,
  dialog,
  ipcMain,
  nativeImage,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { saveRuntimeConfig } from "./runtime-config-loader";
import { parseRuntimeConfig, type RuntimeConfig, type RuntimeConfigResult } from "../shared/runtime-config";

export function setupRuntimeConfigSettings(
  initial: RuntimeConfigResult,
  resolveOwner: (event: IpcMainEvent | IpcMainInvokeEvent) => BrowserWindow | null,
  onSaved: (config: RuntimeConfig) => void,
  allowEditing = true,
) {
  // Preload must keep using this process's active configuration until restart.
  ipcMain.on("runtime-config:get", (event) => {
    event.returnValue = initial;
  });
  if (!allowEditing) return () => {};
  let saved = initial;
  let writing = false;
  const chosenIcons = new WeakMap<BrowserWindow, string>();
  const owner = (event: IpcMainInvokeEvent) => {
    const window = resolveOwner(event);
    if (!window) throw new Error("Invalid settings window");
    return window;
  };
  ipcMain.on("runtime-config:settings-get", (event) => {
    event.returnValue = resolveOwner(event) ? saved : null;
  });
  ipcMain.handle("runtime-config:pick-icon", async (event) => {
    const window = owner(event);
    const result = await dialog.showOpenDialog(window, {
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "ico", "icns"] }],
    });
    const path = result.filePaths[0];
    if (result.canceled || !path) return null;
    if (nativeImage.createFromPath(path).isEmpty()) throw new Error("Invalid application icon");
    chosenIcons.set(window, path);
    return path;
  });
  ipcMain.handle("runtime-config:save", async (event, input: unknown) => {
    const window = owner(event);
    if (writing) throw new Error("Saving runtime configuration");
    const config = parseRuntimeConfig(JSON.stringify(input));
    const existingIcon = saved.ok ? saved.config.iconPath : undefined;
    if (
      config.iconPath &&
      config.iconPath !== existingIcon &&
      (chosenIcons.get(window) !== config.iconPath || nativeImage.createFromPath(config.iconPath).isEmpty())
    ) {
      throw new Error("Invalid application icon");
    }
    writing = true;
    try {
      const stored = await saveRuntimeConfig(config, existingIcon);
      saved = { ok: true, config: stored };
      chosenIcons.delete(window);
      onSaved(stored);
      return stored;
    } finally {
      writing = false;
    }
  });
  ipcMain.handle("runtime-config:restart", (event) => {
    owner(event);
    if (!saved.ok || writing) throw new Error("Runtime configuration is not ready");
    // A cancelled quit (including an unsaved draft) must never start another instance.
    app.off("will-quit", relaunch);
    app.once("will-quit", relaunch);
    app.quit();
  });
  function relaunch() {
    app.relaunch();
  }
  return () => {
    app.off("will-quit", relaunch);
  };
}
