import { expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderWithI18n } from "../../test/i18n";
import { RuntimeSandboxTesting } from "./runtime-sandbox-testing";

const api = vi.hoisted(() => ({ executeRuntimeSandboxTest: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));

it("installs missing sandbox components only after the runtime owner confirms", async () => {
  const missing = {
    os: "darwin", architecture: "arm64", docker: "missing", open_sandbox: "unconfigured", e2e: "waiting_for_sandbox", web_origins: [],
  };
  api.executeRuntimeSandboxTest.mockResolvedValueOnce(missing).mockResolvedValue({ ...missing, install: "running" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  renderWithI18n(<QueryClientProvider client={client}><RuntimeSandboxTesting workspaceId="workspace" runtimeId="runtime" /></QueryClientProvider>);
  const user = userEvent.setup();
  await user.click(screen.getByText("Device automation environment"));
  await user.click(await screen.findByRole("button", { name: "Install and enable" }));
  const dialog = await screen.findByRole("dialog");
  expect(api.executeRuntimeSandboxTest.mock.calls.map((call) => call[2].action)).toEqual(["sandbox_status"]);
  await user.click(within(dialog).getByRole("button", { name: "Install and enable" }));

  await waitFor(() => expect(api.executeRuntimeSandboxTest).toHaveBeenCalledWith("workspace", "runtime", { action: "sandbox_install" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Setting up sandbox testing");
});

it("routes an Agent Device install to the selected runtime after confirmation", async () => {
  api.executeRuntimeSandboxTest.mockReset();
  const state = {
    os: "darwin", architecture: "arm64", docker: "ready", open_sandbox: "ready", e2e: "ready", web_origins: [],
    device_dependencies: [
      { dependency: "desktop", status: "ready", can_install: false },
      { dependency: "mobile", status: "missing", can_install: true },
    ],
  };
  api.executeRuntimeSandboxTest.mockImplementation((_workspace, _runtime, command) =>
    Promise.resolve(command.action === "device_install"
      ? { ...state, device_setup: { dependency: "mobile", status: "running" } } : state),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  renderWithI18n(<QueryClientProvider client={client}><RuntimeSandboxTesting workspaceId="workspace" runtimeId="device-host" /></QueryClientProvider>);
  const user = userEvent.setup();
  await user.click(screen.getByText("Device automation environment"));
  await user.click(await screen.findByRole("button", { name: "Install Agent Device" }));
  let dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(api.executeRuntimeSandboxTest.mock.calls.map((call) => call[2].action)).toEqual(["sandbox_status"]);

  await user.click(screen.getByRole("button", { name: "Install Agent Device" }));
  dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Install" }));
  await waitFor(() => expect(api.executeRuntimeSandboxTest).toHaveBeenCalledWith(
    "workspace", "device-host", { action: "device_install", dependency: "mobile" },
  ));
  expect(await screen.findByText("Setting up Agent Device…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Install Agent Device" })).toBeDisabled();
});
