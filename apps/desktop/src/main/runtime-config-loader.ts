import { app } from "electron";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, extname, join } from "path";
import {
  DEFAULT_RUNTIME_CONFIG,
  parseRuntimeConfig,
  runtimeConfigFromDevEnv,
  type RuntimeConfig,
  type RuntimeConfigEnv,
  type RuntimeConfigResult,
} from "../shared/runtime-config";

export async function loadRuntimeConfig(options: {
  isDev: boolean;
  env: RuntimeConfigEnv;
  configPath?: string;
}): Promise<RuntimeConfigResult> {
  if (options.isDev) {
    try {
      return { ok: true, config: runtimeConfigFromDevEnv(options.env) };
    } catch (err) {
      return { ok: false, error: { message: errorMessage(err) } };
    }
  }

  const configPath = options.configPath ?? desktopConfigPath();
  try {
    const raw = await readFile(configPath, "utf-8");
    return { ok: true, config: parseRuntimeConfig(raw) };
  } catch (err) {
    if (isMissingFileError(err)) {
      return { ok: true, config: { ...DEFAULT_RUNTIME_CONFIG } };
    }
    return {
      ok: false,
      error: {
        message: `Invalid ${configPath}: ${errorMessage(err)}`,
      },
    };
  }
}

export function desktopConfigPath(): string {
  return join(app.getPath("home"), ".multica", "desktop.json");
}

export async function saveRuntimeConfig(config: RuntimeConfig, existingIcon?: string): Promise<RuntimeConfig> {
  const path = desktopConfigPath();
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  let copied: string | undefined;
  try {
    if (config.iconPath && config.iconPath !== existingIcon) {
      copied = join(directory, "desktop-icon-" + randomUUID() + extname(config.iconPath));
      await copyFile(config.iconPath, copied);
    }
    const stored = copied ? { ...config, iconPath: copied } : config;
    await writeFile(temporary, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, path);
    return stored;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    if (copied) await rm(copied, { force: true }).catch(() => undefined);
    throw error;
  }
}

// Keep existing session data and drafts on the first backend only. A new
// backend must never receive the previous backend's localStorage token.
export async function rendererPartition(userData: string, config: RuntimeConfigResult) {
  const key = config.ok
    ? createHash("sha256").update(JSON.stringify([config.config.apiUrl, config.config.wsUrl])).digest("hex")
    : "invalid";
  const marker = join(userData, "desktop-original-backend");
  try {
    await writeFile(marker, key, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  return (await readFile(marker, "utf8")) === key ? undefined : "persist:backend-" + key;
}

function isMissingFileError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === "ENOENT",
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type { RuntimeConfig, RuntimeConfigResult };
