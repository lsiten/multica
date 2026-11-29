import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "../../test/i18n";
import { RuntimeVoiceReadiness } from "./runtime-voice-readiness";

const mocks = vi.hoisted(() => ({ getRuntimeVoiceStatus: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api: mocks }));

it("shows model readiness and checks the same selected runtime again", async () => {
  mocks.getRuntimeVoiceStatus.mockResolvedValueOnce({ phase: "downloading", percent: 47 })
    .mockResolvedValueOnce({ phase: "ready" });
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  renderWithI18n(<QueryClientProvider client={client}>
    <RuntimeVoiceReadiness workspaceId="workspace" runtimeId="device-host" online />
  </QueryClientProvider>);
  expect(await screen.findByText("Downloading speech model · 47%")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("Ready")).toBeVisible();
  expect(mocks.getRuntimeVoiceStatus.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ["workspace", "device-host"], ["workspace", "device-host"],
  ]);
});
