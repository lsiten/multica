import { z } from "zod";
import { parseWithFallback } from "../api/schema";

const sandboxSettings = z.object({
  endpoint: z.string().max(2048),
  image: z.string().max(512),
  api_key: z.string().max(4096).optional(),
  use_server_proxy: z.boolean(),
  disabled: z.boolean(),
  e2e_disabled: z.boolean(),
  web_origins: z.array(z.string().max(512)).max(64).optional(),
});

const installableDeviceDependency = z.enum([
  "desktop", "mobile", "android_tools", "ios_runtime", "appium_android", "appium_ios", "appium_macos", "appium_windows",
]);
const deviceDependency = z.union([installableDeviceDependency, z.enum(["xcode", "android_sdk"])]);
const deviceDependencyStatus = z.object({
  dependency: deviceDependency,
  status: z.enum(["ready", "missing", "unavailable", "external", "installed", "unknown"]).catch("unknown"),
  can_install: z.boolean().optional().catch(false).default(false),
  permissions: z.boolean().optional().catch(false).default(false),
});
const deviceSetupStatus = z.object({
  dependency: installableDeviceDependency,
  status: z.enum(["running", "completed", "failed", "interrupted"]),
  error: z.string().optional().catch(undefined),
});
export type InstallableDeviceDependency = z.infer<typeof installableDeviceDependency>;
export type DeviceDependencyStatus = z.infer<typeof deviceDependencyStatus>;

export const sandboxTestCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["sandbox_status", "sandbox_check", "sandbox_install", "device_desktop_permissions"]) }),
  z.object({ action: z.literal("sandbox_configure"), sandbox: sandboxSettings }),
  z.object({ action: z.literal("device_install"), dependency: installableDeviceDependency }),
]);

export const sandboxTestEnvironmentSchema = z.object({
  os: z.string().min(1),
  architecture: z.string().min(1),
  docker: z.enum(["ready", "missing", "unavailable", "unknown"]).catch("unknown"),
  docker_version: z.string().optional().catch(undefined),
  docker_memory_bytes: z.number().nonnegative().optional().catch(undefined),
  open_sandbox: z.enum(["ready", "unconfigured", "invalid_config", "disabled", "unavailable", "unknown"]).catch("unknown"),
  e2e: z.enum(["ready", "disabled", "waiting_for_sandbox", "needs_self_check", "unknown"]).catch("unknown"),
  endpoint: z.string().optional().catch(undefined),
  e2e_image: z.string().optional().catch(undefined),
  has_api_key: z.boolean().optional().catch(false).default(false),
  use_server_proxy: z.boolean().optional().catch(false).default(false),
  disabled: z.boolean().optional().catch(false).default(false),
  e2e_disabled: z.boolean().optional().catch(false).default(false),
  managed: z.boolean().optional().catch(false).default(false),
  install: z.enum(["running", "completed", "failed", "interrupted"]).optional().catch(undefined),
  install_error: z.string().optional().catch(undefined),
  checked_at: z.iso.datetime().optional().catch(undefined),
  device_dependencies: z.array(z.unknown()).optional().catch([]).default([]).transform((entries) =>
    entries.flatMap((entry) => {
      const parsed = deviceDependencyStatus.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
  device_setup: deviceSetupStatus.optional().catch(undefined),
  web_origins: z.array(z.string()).nullish().transform((value) => value ?? []).catch([]),
});

export type SandboxTestCommand = z.input<typeof sandboxTestCommandSchema>;
export type SandboxTestEnvironment = z.infer<typeof sandboxTestEnvironmentSchema>;

export function parseSandboxTestEnvironment(raw: unknown): SandboxTestEnvironment {
  const result = parseWithFallback<SandboxTestEnvironment | null>(raw, sandboxTestEnvironmentSchema, null, {
    endpoint: "runtime sandbox test environment",
  });
  if (result === null) throw new Error("Invalid sandbox test environment response");
  return result;
}
