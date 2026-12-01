import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { TestDevice, TestDeviceUpdate } from "@multica/core/types/test-device";
import type { ComponentProps } from "react";
import { renderWithI18n } from "../../test/i18n";
import { WorkspaceTestDevices } from "./workspace-test-devices";

const api = vi.hoisted(() => ({
  discoverTestDevices: vi.fn(),
  listTestDevices: vi.fn(),
  updateTestDevice: vi.fn(),
}));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("../../navigation", () => ({
  AppLink: (props: ComponentProps<"a">) => <a {...props} />,
}));

function setup(initialDevices: TestDevice[] = []) {
  let devices = initialDevices;
  api.discoverTestDevices.mockReset().mockImplementation(async () => devices);
  api.listTestDevices.mockReset().mockImplementation(async () => devices);
  api.updateTestDevice.mockReset().mockImplementation(async (_workspace: string, id: string, update: TestDeviceUpdate) => {
    devices = devices.map((device) => device.id === id ? { ...device, registered: update.registered } : device);
    return devices;
  });
  const client = new QueryClient();
  const view = (scanRuntimeId?: string) => <QueryClientProvider client={client}>
    <WorkspaceTestDevices workspaceId="workspace" workspaceSlug="demo" scanRuntimeId={scanRuntimeId} />
  </QueryClientProvider>;
  return { ...renderWithI18n(view("runtime-a")), view, user: userEvent.setup() };
}

function device(name: string, platform: TestDevice["platform"], kind: TestDevice["kind"], registered: boolean): TestDevice {
  return {
    id: name,
    name,
    runtime_id: "runtime-a",
    runtime_name: "Test host",
    platform,
    kind,
    presence: "online",
    registered,
    busy: false,
    driver_ready: true,
    can_manage: true,
    policy_revision: 3,
  };
}

it("discovers once when opened and scans the newly selected online runtime", async () => {
  const { user, rerender, view } = setup();
  expect(api.discoverTestDevices).not.toHaveBeenCalled();
  await user.click(screen.getByText("Test hosts and devices"));
  await waitFor(() => expect(api.discoverTestDevices).toHaveBeenCalledWith("workspace", "runtime-a"));
  expect(api.discoverTestDevices).toHaveBeenCalledTimes(1);

  rerender(view(undefined));
  expect(screen.getByRole("button", { name: /Discover/ })).toBeDisabled();
  rerender(view("runtime-b"));
  await waitFor(() => expect(api.discoverTestDevices).toHaveBeenLastCalledWith("workspace", "runtime-b"));
  expect(api.discoverTestDevices).toHaveBeenCalledTimes(2);
});

it("combines operating system and device type filters across both lists", async () => {
  const { user } = setup([
    device("iPhone simulator", "ios", "simulator", true),
    device("iOS virtual machine", "ios", "virtual_machine", false),
    device("iPhone", "ios", "physical", true),
    device("Android phone", "android", "physical", false),
    device("Windows host", "windows", "desktop", true),
  ]);
  await user.click(screen.getByText("Test hosts and devices"));
  const os = await screen.findByRole("combobox", { name: "Operating system" });
  const type = screen.getByRole("combobox", { name: "Device type" });

  await user.selectOptions(os, "ios");
  await user.selectOptions(type, "virtual");
  expect(within(screen.getByRole("region", { name: "Added" })).getByText("iPhone simulator")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "Not added" })).getByText("iOS virtual machine")).toBeVisible();
  expect(screen.queryByText("iPhone", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText("Android phone")).not.toBeInTheDocument();

  await user.selectOptions(type, "physical");
  expect(screen.getByText("iPhone", { exact: true })).toBeVisible();
  expect(screen.queryByText("iOS virtual machine")).not.toBeInTheDocument();
});

it("moves a device to Added after one click even if the follow-up refresh fails", async () => {
  const { user } = setup([device("iPhone", "ios", "physical", false)]);
  await user.click(screen.getByText("Test hosts and devices"));
  await waitFor(() => expect(screen.getByRole("button", { name: "Discover devices" })).toBeEnabled());
  api.listTestDevices.mockRejectedValueOnce(new Error("Refresh failed"));
  await user.click(await screen.findByRole("button", { name: "Add device" }));

  await waitFor(() => expect(api.updateTestDevice).toHaveBeenCalledWith("workspace", "iPhone", {
    name: "iPhone",
    registered: true,
    expected_revision: 3,
    policy: { allow_automatic: false, requires_confirmation: true, grants: [] },
  }));
  const added = within(screen.getByRole("region", { name: "Added" }));
  expect(await added.findByRole("button", { name: "Manage access" })).toBeVisible();
  expect(added.getByText("iPhone")).toBeVisible();
  expect(await screen.findByRole("alert")).toHaveTextContent("Refresh failed");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
