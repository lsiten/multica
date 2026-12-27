// Run the real main process, preload and renderer in a private profile.
// Intercept startup before the first window can contact a local daemon.
const { app, ipcMain } = require("electron");
const { join } = require("node:path");

if (app.isPackaged || !process.env.MULTICA_E2E_APP_DATA) throw new Error("Missing desktop test profile");
app.setPath("appData", process.env.MULTICA_E2E_APP_DATA);
app.setAsDefaultProtocolClient = () => false;
// There is no daemon to stop or confirm with in a renderer-only run.
app.once("before-quit", () => app.exit(0));
const handle = ipcMain.handle.bind(ipcMain);
const isolated = new Set([
  "daemon:set-target-api-url", "daemon:auto-start", "daemon:sync-token", "daemon:clear-token",
  "daemon:start", "daemon:restart", "daemon:stop",
]);
ipcMain.handle = (channel, listener) => handle(channel, isolated.has(channel) ? async () => undefined : listener);

require(join(__dirname, "../../apps/desktop/out/main/index.js"));
