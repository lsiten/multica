// Run the real main process, preload and renderer in a private profile.
// Intercept startup before the first window can contact a local daemon.
const { app, ipcMain } = require("electron");
const { join } = require("node:path");

if (app.isPackaged || !process.env.MULTICA_E2E_APP_DATA) throw new Error("Missing desktop test profile");
// Native helpers also consult the home directory independently of appData.
process.env.HOME = process.env.MULTICA_E2E_APP_DATA;
process.env.USERPROFILE = process.env.MULTICA_E2E_APP_DATA;
app.setPath("appData", process.env.MULTICA_E2E_APP_DATA);
app.setAsDefaultProtocolClient = () => false;
// Return control to the automation connection before exiting. There is no
// daemon to confirm with in this isolated renderer fixture.
app.once("before-quit", (event) => {
  event.preventDefault();
  setImmediate(() => app.exit(0));
});
const handle = ipcMain.handle.bind(ipcMain);
const isolated = new Set([
  "daemon:set-target-api-url", "daemon:auto-start", "daemon:sync-token", "daemon:clear-token",
  "daemon:start", "daemon:restart", "daemon:stop",
]);
const storage = require("./desktop-storage.cjs");
ipcMain.handle = (channel, listener) => {
  if (channel === "daemon:get-storage") return handle(channel, storage.get);
  if (channel === "daemon:clean-storage") return handle(channel, storage.clean);
  if (channel === "daemon:reveal-storage-path") return handle(channel, storage.reveal);
  return handle(channel, isolated.has(channel) ? async () => undefined : listener);
};

require(join(__dirname, "../../apps/desktop/out/main/index.js"));
