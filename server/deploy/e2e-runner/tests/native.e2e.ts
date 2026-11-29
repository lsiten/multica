import { writeFile } from "node:fs/promises";
import { request } from "node:https";
import { expect, test } from "e2e";
import { InfrastructureError } from "e2e/engine";

type DeviceCheck = { readonly found: boolean; readonly screenshot?: string; readonly steps?: readonly unknown[] };

function checkDevice(endpoint: string, token: string): Promise<DeviceCheck> {
  return new Promise((resolve, reject) => {
    const call = request(endpoint, { method: "POST", headers: { Authorization: `Bearer ${token}` } }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 512 * 1024) response.destroy(new Error("The test device response exceeds its limit."));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (typeof value !== "object" || value === null) throw new Error("Invalid test device response.");
          if (response.statusCode !== 200 || !("found" in value) || typeof value.found !== "boolean") {
            throw new Error("error" in value && typeof value.error === "string" ? value.error.slice(0, 280) : "The test device could not perform the requested operation.");
          }
          resolve({
            found: value.found,
            ...("screenshot" in value && typeof value.screenshot === "string" ? { screenshot: value.screenshot } : {}),
            ...("steps" in value && Array.isArray(value.steps) ? { steps: value.steps } : {}),
          });
        } catch (error) { reject(error); }
      });
    });
    call.on("error", reject);
    call.setTimeout(55000, () => call.destroy(new Error("The test device timed out.")));
    call.end();
  });
}

test("the authorized app displays the expected native control", async () => {
  const endpoint = process.env["MULTICA_E2E_BRIDGE_URL"];
  const token = process.env["MULTICA_E2E_BRIDGE_TOKEN"];
  if (!endpoint || !token) throw new InfrastructureError("DEVICE_BRIDGE_UNAVAILABLE", "A test device reservation is required.");
  const result = await checkDevice(endpoint, token).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "The test host did not respond.";
    throw new InfrastructureError("DEVICE_BRIDGE_UNAVAILABLE", message);
  });
  if (result.screenshot) await writeFile(".e2e/multica-screenshot.png", Buffer.from(result.screenshot, "base64"));
  if (result.steps) await writeFile(".e2e/multica-steps.json", JSON.stringify(result.steps));
  await expect(result.found).toBe(true);
});
