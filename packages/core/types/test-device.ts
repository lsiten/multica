import { z } from "zod";
import { parseWithFallback } from "../api/schema";

export const testDeviceOperations = ["read_ui", "screenshot", "interact", "launch"] as const;
export const testDevicePrincipalKinds = ["member", "agent", "project"] as const;
const principalSchema = z.object({ kind: z.enum(testDevicePrincipalKinds), id: z.uuid() });
const grantSchema = z.object({
  principal: principalSchema,
  applications: z.array(z.string().min(1).max(260)).min(1).max(64),
  operations: z.array(z.enum(testDeviceOperations)).min(1).max(testDeviceOperations.length),
});
const policySchema = z.object({
  allow_automatic: z.boolean(),
  requires_confirmation: z.boolean(),
  grants: z.array(grantSchema).max(128),
});
const responsePolicy = policySchema.extend({ grants: z.array(grantSchema).nullish().transform((value) => value ?? []) });

export const testDeviceUpdateSchema = z.object({
  name: z.string().max(180),
  registered: z.boolean(),
  expected_revision: z.number().int().nonnegative(),
  policy: policySchema,
});

export const deviceSchema = z.object({
  id: z.uuid(),
  runtime_id: z.uuid(),
  runtime_name: z.string(),
  platform: z.enum(["windows", "macos", "android", "ios", "linux", "unknown"]).catch("unknown"),
  kind: z.enum(["desktop", "physical", "simulator", "virtual_machine", "unknown"]).catch("unknown"),
  name: z.string(),
  presence: z.enum(["online", "offline", "unauthorized", "on_demand", "runtime_offline", "unknown"]).catch("unknown"),
  last_online_at: z.iso.datetime({ offset: true }).nullish().catch(undefined),
  registered: z.boolean().catch(false),
  busy: z.boolean().catch(false),
  driver_ready: z.boolean().optional().catch(false).default(false),
  can_manage: z.boolean().catch(false),
  policy_revision: z.number().int().nonnegative(),
  policy: responsePolicy.optional().catch(undefined),
});

export type TestDevice = z.infer<typeof deviceSchema>;
export type TestDeviceUpdate = z.input<typeof testDeviceUpdateSchema>;
export type TestDeviceGrant = z.infer<typeof grantSchema>;
export type TestDevicePrincipalKind = z.infer<typeof principalSchema>["kind"];

export function parseTestDevices(value: unknown): TestDevice[] {
  const result = parseWithFallback<TestDevice[] | null>(value, z.array(deviceSchema), null, { endpoint: "workspace test devices" });
  if (result === null) throw new Error("Invalid workspace test devices response");
  return result;
}
