import { _electron, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export async function launchTestDesktop() {
  const require = createRequire(resolve("apps/desktop/package.json"));
  const executablePath: string = require("electron");
  const dir = await mkdtemp(join(tmpdir(), "multica-electron-"));
  const suffix = basename(dir);
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined;
  const close = async () => {
    try {
      await app?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  try {
    // An Electron-hosted terminal may launch children in Node mode.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({
      executablePath,
      args: [resolve("e2e/fixtures/desktop-main.cjs")],
      env: {
        ...env,
        NODE_ENV: "development",
        MULTICA_E2E_APP_DATA: dir,
        DESKTOP_APP_SUFFIX: suffix,
        MULTICA_DEV_PROFILE: suffix,
        MULTICA_DEV_AUTH_TOKEN: "",
        ELECTRON_RENDERER_URL: "",
      },
      timeout: 60_000,
    });
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(join(dir, `Multica Canary ${suffix}`));
    return { app, close };
  } catch (error) {
    await close();
    throw error;
  }
}
