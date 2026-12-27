// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir() },
}));

import { DEFAULT_RUNTIME_CONFIG } from "../shared/runtime-config";
import { loadRuntimeConfig, rendererPartition } from "./runtime-config-loader";

async function tempConfigDir() {
  const dir = await mkdtemp(join(tmpdir(), "multica-desktop-config-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("loadRuntimeConfig", () => {
  it("retains existing drafts on the original backend and isolates subsequent hosts", async () => {
    const dir = await tempConfigDir();
    const initial = { ok: true, config: DEFAULT_RUNTIME_CONFIG } as const;
    const next = { ok: true, config: { ...initial.config, apiUrl: "https://other.example" } } as const;
    expect(await rendererPartition(dir, initial)).toBeUndefined();
    const isolated = await rendererPartition(dir, next);
    expect(isolated).toMatch(/^persist:backend-/);
    expect(await rendererPartition(dir, initial)).toBeUndefined();
    expect(await rendererPartition(dir, next)).toEqual(isolated);
    expect(await rendererPartition(dir, { ...next, config: { ...next.config, wsUrl: "wss://new.example/ws" } })).not.toEqual(isolated);
  });
  it("uses dev env and ignores desktop.json during electron-vite dev", async () => {
    const dir = await tempConfigDir();
    const configPath = join(dir, "desktop.json");
    await writeFile(
      configPath,
      JSON.stringify({ schemaVersion: 1, apiUrl: "https://prod.example.com" }),
    );

    await expect(
      loadRuntimeConfig({
        isDev: true,
        configPath,
        env: {
          apiUrl: "http://localhost:8080",
          wsUrl: "ws://localhost:8080/ws",
          appUrl: "http://localhost:3000",
        },
      }),
    ).resolves.toEqual({
      ok: true,
      config: {
        schemaVersion: 1,
        apiUrl: "http://localhost:8080",
        wsUrl: "ws://localhost:8080/ws",
        appUrl: "http://localhost:3000",
        appName: "Multica",
      },
    });
  });

  it("uses cloud defaults when packaged config is absent", async () => {
    const dir = await tempConfigDir();
    await expect(
      loadRuntimeConfig({
        isDev: false,
        configPath: join(dir, "missing.json"),
        env: {},
      }),
    ).resolves.toEqual({
      ok: true,
      config: {
        schemaVersion: 1,
        apiUrl: "https://multica.lene.fun",
        wsUrl: "wss://multica.lene.fun/ws",
        appUrl: "https://multica.lene.fun",
        appName: "Multica",
      },
    });
  });

  it("parses a valid packaged desktop.json", async () => {
    const dir = await tempConfigDir();
    const configPath = join(dir, "desktop.json");
    await writeFile(
      configPath,
      JSON.stringify({ schemaVersion: 1, apiUrl: "https://api.example.com" }),
    );

    await expect(
      loadRuntimeConfig({ isDev: false, configPath, env: {} }),
    ).resolves.toEqual({
      ok: true,
      config: {
        schemaVersion: 1,
        apiUrl: "https://api.example.com",
        wsUrl: "wss://api.example.com/ws",
        appUrl: "https://example.com",
        appName: "Multica",
      },
    });
  });

  it("fails closed when packaged desktop.json is invalid", async () => {
    const dir = await tempConfigDir();
    const configPath = join(dir, "desktop.json");
    await writeFile(configPath, "{");

    const result = await loadRuntimeConfig({ isDev: false, configPath, env: {} });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain(configPath);
      expect(result.error.message).toContain("Invalid desktop runtime config JSON");
    }
  });
});
