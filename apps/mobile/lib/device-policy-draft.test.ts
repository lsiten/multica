// @vitest-environment node
import { expect, it } from "vitest";
import type { TestDevice } from "@multica/core/types/test-device";
import { confirmsDeviceSave, devicePolicyDraft, devicePolicyUpdate, sameDeviceSettings } from "./device-policy-draft";

const device: TestDevice = {
  id:"dev", runtime_id:"host", runtime_name:"Host", platform:"ios", kind:"physical",
  presence:"online", can_manage:true, driver_ready:true, registered:true, busy:false,
  name:"Phone", policy_revision:4, policy:{ allow_automatic:false, requires_confirmation:true, grants:[] },
};

it("fences a save on the exact device draft, revision and grants", () => {
  const submitted = { ...devicePolicyDraft(device), name:"Mobile" };
  const confirmed = { ...device, name:"Mobile", policy_revision:5 };
  expect(devicePolicyUpdate(submitted).expected_revision).toBe(4);
  expect(confirmsDeviceSave(confirmed,submitted)).toBe(true);
  expect(confirmsDeviceSave({ ...confirmed, policy_revision:6 },submitted)).toBe(false);
  expect(confirmsDeviceSave({ ...confirmed, can_manage:false },submitted)).toBe(false);
  expect(confirmsDeviceSave(device,submitted)).toBe(false);
  expect(sameDeviceSettings({ ...submitted, grants:[{
    principal:{ kind:"member",id:"member" }, applications:["app"], operations:["interact"],
  }] },devicePolicyDraft(confirmed))).toBe(false);
});
