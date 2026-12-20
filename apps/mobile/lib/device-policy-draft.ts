import { testDeviceUpdateSchema, type TestDevice, type TestDeviceGrant } from "@multica/core/types/test-device";

export function devicePolicyDraft(device: TestDevice) {
  return {
    name: device.name,
    registered: device.registered,
    automatic: device.policy?.allow_automatic ?? false,
    confirmation: device.policy?.requires_confirmation ?? true,
    grants: device.policy?.grants ?? [],
    revision: device.policy_revision,
  };
}
export type DevicePolicyDraft = ReturnType<typeof devicePolicyDraft>;

export function devicePolicyUpdate(draft: DevicePolicyDraft) {
  return testDeviceUpdateSchema.parse({
    name: draft.name.trim(),
    registered: draft.registered,
    expected_revision: draft.revision,
    policy: {
      allow_automatic: draft.automatic,
      requires_confirmation: draft.confirmation,
      grants: draft.grants.map((grant) => ({
        ...grant, applications: grant.applications.map((value) => value.trim()).filter(Boolean),
      })),
    },
  });
}

export function sameDeviceSettings(a: DevicePolicyDraft, b: DevicePolicyDraft) {
  const grants = (items: TestDeviceGrant[]) => items.map(({ principal, applications, operations }) =>
    [principal.kind, principal.id, applications, operations]);
  return a.name === b.name && a.registered === b.registered && a.automatic === b.automatic &&
    a.confirmation === b.confirmation && JSON.stringify(grants(a.grants)) === JSON.stringify(grants(b.grants));
}

export function confirmsDeviceSave(device: TestDevice | undefined, submitted: DevicePolicyDraft) {
  if (!device?.can_manage || device.policy_revision !== submitted.revision + 1) return false;
  const update = devicePolicyUpdate(submitted);
  // Clearing an override makes the device's discovered name visible again.
  return sameDeviceSettings(devicePolicyDraft(device), {
    ...submitted, name: update.name || device.name, grants: update.policy.grants,
  });
}
