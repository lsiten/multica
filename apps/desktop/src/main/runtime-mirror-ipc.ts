import { ipcMain, type IpcMainEvent, type WebContents } from "electron";
import { RUNTIME_MIRROR_CHANNEL, RUNTIME_MIRROR_KEYBOARD_CHANNEL } from "../shared/runtime-mirror-window";
import type { RuntimeMirrorWindowManager } from "./runtime-mirror-window-manager";

type MirrorActions = Pick<RuntimeMirrorWindowManager, "open" | "close" | "move" | "resize" | "mediaSourceId">;

export function registerRuntimeMirrorIPC(
  windows: MirrorActions,
  releases: WeakMap<WebContents, () => void>,
  trusted: (event: IpcMainEvent) => boolean,
) {
  ipcMain.handle(RUNTIME_MIRROR_CHANNEL, (event, action: unknown, payload: unknown) => {
    switch (action) {
      case "open":
        return windows.open(event, payload);
      case "close":
        return windows.close(event);
      case "resize":
        return windows.resize(event, payload);
      case "move":
        return windows.move(event, payload);
      case "media-source":
        return windows.mediaSourceId(event);
      default:
        return false;
    }
  });

  ipcMain.on(RUNTIME_MIRROR_KEYBOARD_CHANNEL, (event, active: unknown) => {
    const contents = event.sender;
    if (typeof active !== "boolean" || !event.senderFrame || event.senderFrame !== contents.mainFrame) return;
    if (!active) {
      releases.get(contents)?.();
      return;
    }
    if (!trusted(event) || releases.has(contents)) return;
    const release = () => {
      releases.delete(contents);
      if (contents.isDestroyed()) return;
      contents.setIgnoreMenuShortcuts(false);
      contents.off("leave-html-full-screen", release);
      contents.off("did-start-loading", release);
      contents.off("blur", release);
      contents.off("destroyed", release);
    };
    releases.set(contents, release);
    contents.on("leave-html-full-screen", release);
    contents.on("did-start-loading", release);
    contents.on("blur", release);
    contents.on("destroyed", release);
    contents.setIgnoreMenuShortcuts(true);
  });
}
