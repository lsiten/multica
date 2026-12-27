// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { api } from "../api";
import { projectDeliverySchema } from "../api/project-delivery";
import { projectDeliveryOptions } from "./delivery";

vi.mock("../api", () => ({ api: { getProjectDelivery: vi.fn() } }));

it("never caches delivery data from a different workspace and accepts legacy unscoped responses", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const options = projectDeliveryOptions("workspace", "project");
  const legacy = { batches: [], requirements: [] };
  const read = vi.mocked(api.getProjectDelivery)
    .mockResolvedValueOnce(projectDeliverySchema.parse({ ...legacy, workspace_id: "ea6e1234-679a-46aa-bfa5-2623f665182b" }))
    .mockResolvedValueOnce(projectDeliverySchema.parse(legacy));

  await expect(client.fetchQuery(options)).rejects.toThrow("another workspace");
  expect(client.getQueryData(options.queryKey)).toBeUndefined();
  await expect(client.fetchQuery(options)).resolves.toMatchObject(legacy);
  expect(read).toHaveBeenCalledTimes(2);
  client.clear();
});
