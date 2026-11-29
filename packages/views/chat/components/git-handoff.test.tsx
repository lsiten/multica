// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, api } from "@multica/core/api";
import { createAuthStore, registerAuthStore, useAuthStore } from "@multica/core/auth";
import { useGitHandoffAttemptStore } from "@multica/core/chat";
import type { PagedReviewInput } from "@multica/core/types/local-review-pages";
import { renderWithI18n } from "../../test/i18n";
import { reviewFileFixture, reviewManifestFixture } from "../../test/local-review-pages";
import enChat from "../../locales/en/chat.json";
import { ChatChangesPanel } from "./chat-changes-panel";

const services = vi.hoisted(() => ({
  listProjects: vi.fn(), listRuntimes: vi.fn(), listProjectResources: vi.fn(),
  startWorkspaceGitHandoff: vi.fn<typeof import("@multica/core/api").api.startWorkspaceGitHandoff>(),
  getWorkspaceGitHandoff: vi.fn<typeof import("@multica/core/api").api.getWorkspaceGitHandoff>(),
  cancelWorkspaceGitHandoff: vi.fn<typeof import("@multica/core/api").api.cancelWorkspaceGitHandoff>(),
  readGitHistory: vi.fn<(input: PagedReviewInput) => Promise<{ head?: string; commits: { sha: string; subject: string }[]; next_offset: number; has_more: boolean }>>(),
}));

vi.mock("@multica/core/api", async (real) => ({ ...await real<typeof import("@multica/core/api")>(), api: services }));
vi.mock("../../platform/local-review-pages", () => ({
  readReviewRepositories: (input: PagedReviewInput) => Promise.resolve({ repositories: [input.path] }),
  readLocalIndex: async () => ({ status: { branch: "main", head: "a".repeat(40), files: [] } }),
  readGitHistory: services.readGitHistory,
  readGitManifest: (input: PagedReviewInput) => Promise.resolve(reviewManifestFixture(input)),
  readReviewFile: (input: PagedReviewInput) => Promise.resolve(reviewFileFixture(input)),
}));

const workspace = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const source = {
  projectId: "11111111-1111-4111-8111-111111111111",
  resourceId: "22222222-2222-4222-8222-222222222222",
  runtimeId: "33333333-3333-4333-8333-333333333333",
  path: "/s",
};
const sourceRepo = "44444444-4444-4444-8444-444444444444";
const sourceSender = "99999999-9999-4999-8999-999999999999";
const target = {
  projectId: "55555555-5555-4555-8555-555555555555",
  resourceId: "66666666-6666-4666-8666-666666666666",
  runtimeId: "77777777-7777-4777-8777-777777777777",
  path: "/t",
};
const targetRepo = "88888888-8888-4888-8888-888888888888";
const selectedCommit = "b".repeat(40);
const otherCommit = "c".repeat(40);
const targetHead = "d".repeat(40);
const capability = "workspace-git-handoff-v1";
const git = enChat.git_handoff;

function runtimes(sourceCapabilities: readonly string[]) {
  const scope = { workspace_id: workspace, runtime_mode: "local", status: "online" };
  return [
    { ...scope, id: source.runtimeId, daemon_id: "source", owner_id: "owner", name: "Source", metadata: { capabilities: sourceCapabilities } },
    { ...scope, id: target.runtimeId, daemon_id: "target", owner_id: "owner", name: "Target", metadata: { capabilities: [capability] } },
    { ...scope, id: "other", daemon_id: "target", owner_id: "other", name: "Other user's runtime", metadata: { capabilities: [capability] } },
  ];
}

beforeEach(() => {
  useGitHandoffAttemptStore.setState({}, true);
  Object.values(services).forEach((service) => service.mockReset());
  registerAuthStore(createAuthStore({ api, storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } }));
  useAuthStore.setState({ user: {
    id: "owner", name: "Owner", email: "owner@example.test", profile_description: "",
    avatar_url: null, onboarded_at: null, onboarding_questionnaire: {}, language: null, timezone: null,
    created_at: "2026-01-01", updated_at: "2026-01-01",
  } });
  services.listProjects.mockResolvedValue({ projects: [{ id: target.projectId, workspace_id: workspace, title: "Destination project" }] });
  services.listRuntimes.mockResolvedValue(runtimes([capability]));
  services.listProjectResources.mockImplementation(async (id: string) => {
    const dir = id === source.projectId ? source : target;
    const daemon = id === source.projectId ? "source" : "target";
    const repo = id === source.projectId ? sourceRepo : targetRepo;
    const url = id === source.projectId ? "git@github.com:Example/Repo.git" : "https://github.com/Example/Repo";
    return { resources: [
      { id: dir.resourceId, workspace_id: workspace, project_id: id, resource_type: "local_directory", resource_ref: { local_path: dir.path, daemon_id: daemon } },
      { id: repo, workspace_id: workspace, project_id: id, resource_type: "github_repo", resource_ref: { url } },
    ] };
  });
  services.readGitHistory.mockImplementation(async (input) => {
    if (input.project_resource_id === source.resourceId && input.runtime_id === source.runtimeId && input.path === source.path) {
      return { head: otherCommit, commits: [{ sha: otherCommit, subject: "Newer" }, { sha: selectedCommit, subject: "Send this one" }], next_offset: 2, has_more: false };
    }
    if (input.project_resource_id === target.resourceId && input.runtime_id === target.runtimeId && input.path === target.path && input.limit === 1) {
      return { head: targetHead, commits: [], next_offset: 0, has_more: false };
    }
    throw new Error("Unexpected checkout history request");
  });
});
afterEach(cleanup);

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderWithI18n(<QueryClientProvider client={client}><ChatChangesPanel
    request={{ workspace_id: workspace, runtime_id: source.runtimeId, project_resource_id: source.resourceId, path: source.path }}
    handoffSource={source} onChanged={vi.fn()} onInvalidBinding={vi.fn()}
  /></QueryClientProvider>);
}

async function prepareSelectedCommit() {
  const user = userEvent.setup();
  renderPanel();
  await user.click(await screen.findByRole("button", { name: "Commits" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Commits" }), selectedCommit);
  await user.click(await screen.findByRole("button", { name: git.send }));
  const dialog = within(await screen.findByRole("dialog", { name: git.send }));
  expect(dialog.getByText(selectedCommit)).toBeInTheDocument();
  expect(services.startWorkspaceGitHandoff).not.toHaveBeenCalled();
  expect(services.getWorkspaceGitHandoff).not.toHaveBeenCalled();
  await user.selectOptions(dialog.getByRole("combobox", { name: git.repository }), sourceRepo);
  await user.selectOptions(dialog.getByRole("combobox", { name: enChat.workspace_handoff.project }), target.projectId);
  const option = await dialog.findByRole("option", { name: "/t · Target" });
  expect(dialog.queryByRole("option", { name: /Other user's runtime/ })).not.toBeInTheDocument();
  await user.selectOptions(dialog.getByRole("combobox", { name: enChat.workspace_handoff.runtime_directory }), option);
  expect(await dialog.findByText(targetHead)).toBeInTheDocument();
  return { user, dialog };
}

it("sends the selected full SHA against the destination HEAD and shows the confirmed isolated ref", async () => {
  services.startWorkspaceGitHandoff.mockImplementation(async (_ws, request) => ({ id: request.id, state: "receiving" }));
  services.getWorkspaceGitHandoff
    .mockImplementationOnce(async (_ws, id) => ({ id, state: "receiving", progress: { received_bytes: 8192, total_bytes: 8192 } }))
    .mockImplementation(async (_ws, id) => ({ id, state: "copied", isolated_ref: `refs/multica/handoffs/${id}` }));
  const { user, dialog } = await prepareSelectedCommit();

  await user.click(dialog.getByRole("button", { name: git.send }));
  expect(await dialog.findByText(git.receiving)).toBeInTheDocument();
  const posted = services.startWorkspaceGitHandoff.mock.calls[0]?.[1];
  expect(services.startWorkspaceGitHandoff).toHaveBeenCalledWith(workspace, {
    id: posted?.id,
    source: { runtime_id: source.runtimeId, project_resource_id: source.resourceId, repository_resource_id: sourceRepo, path: source.path },
    destination: { runtime_id: target.runtimeId, project_resource_id: target.resourceId, repository_resource_id: targetRepo, path: target.path },
    base_oid: targetHead, head_oid: selectedCommit,
  });
  expect(await dialog.findByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  expect(dialog.queryByText(`refs/multica/handoffs/${posted?.id}`)).not.toBeInTheDocument();
  expect(await dialog.findByText(`refs/multica/handoffs/${posted?.id}`, {}, { timeout: 4000 })).toBeInTheDocument();
  expect(dialog.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("cancels an admitted handoff and shows an unknown receipt without a success ref", async () => {
  services.startWorkspaceGitHandoff.mockImplementation(async (_ws, request) => ({ id: request.id, state: "receiving" }));
  services.getWorkspaceGitHandoff.mockImplementation(async (_ws, id) => ({ id, state: "receiving" }));
  services.cancelWorkspaceGitHandoff.mockImplementation(async (_ws, id) => ({ id, state: "unknown" }));
  const { user, dialog } = await prepareSelectedCommit();

  await user.click(dialog.getByRole("button", { name: git.send }));
  await user.click(await dialog.findByRole("button", { name: git.cancel }));
  expect(await dialog.findByText(git.unknown)).toBeInTheDocument();
  expect(dialog.queryByText(git.copied)).not.toBeInTheDocument();
  expect(dialog.queryByText(/refs\/multica\/handoffs\//)).not.toBeInTheDocument();
  expect(dialog.getByRole("combobox", { name: git.repository })).toBeDisabled();
  expect(dialog.queryByRole("button", { name: git.send })).not.toBeInTheDocument();
  expect(services.cancelWorkspaceGitHandoff).toHaveBeenCalledWith(workspace, services.startWorkspaceGitHandoff.mock.calls[0]?.[1].id);
});

it("retries an unconfirmed start with the original operation ID and selection", async () => {
  services.startWorkspaceGitHandoff
    .mockRejectedValueOnce(new TypeError("Connection lost"))
    .mockImplementationOnce(async (_ws, request) => ({ id: request.id, state: "copied", isolated_ref: `refs/multica/handoffs/${request.id}` }));
  services.getWorkspaceGitHandoff.mockRejectedValue(new ApiError("Not found", 404, "Not Found"));
  const { user, dialog } = await prepareSelectedCommit();

  await user.click(dialog.getByRole("button", { name: git.send }));
  expect(await dialog.findByText(git.unknown)).toBeInTheDocument();
  await user.click(await dialog.findByRole("button", { name: enChat.workspace_handoff.retry }));
  expect(await dialog.findByText(git.copied)).toBeInTheDocument();
  expect(services.startWorkspaceGitHandoff).toHaveBeenCalledTimes(2);
  expect(services.startWorkspaceGitHandoff.mock.calls[1]).toEqual(services.startWorkspaceGitHandoff.mock.calls[0]);
});

it("checks the original ID after an unconfirmed handoff is closed and reopened", async () => {
  const [origin, ...otherRuntimes] = runtimes([]);
  if (!origin) throw new Error("Missing test source");
  const sender = { ...origin, id: sourceSender, metadata: { capabilities: [capability] } };
  services.listRuntimes.mockResolvedValue([
    origin,
    { ...sender, id: "wrong-owner", owner_id: "other" },
    { ...sender, id: "wrong-workspace", workspace_id: target.projectId },
    { ...sender, id: "wrong-mode", runtime_mode: "cloud" },
    ...otherRuntimes,
    sender,
  ]);
  services.startWorkspaceGitHandoff.mockRejectedValueOnce(new TypeError("Connection lost"));
  services.getWorkspaceGitHandoff
    .mockRejectedValueOnce(new ApiError("Not found", 404, "Not Found"))
    .mockImplementation(async (_ws, id) => ({ id, state: "copied", isolated_ref: `refs/multica/handoffs/${id}` }));
  const { user, dialog } = await prepareSelectedCommit();
  await user.click(dialog.getByRole("button", { name: git.send }));
  await waitFor(() => expect(services.getWorkspaceGitHandoff).toHaveBeenCalledTimes(1));
  await user.click(dialog.getByRole("button", { name: enChat.file_creation.close }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: git.send })).not.toBeInTheDocument());

  await user.click(screen.getByRole("button", { name: "Uncommitted" }));
  await user.click(screen.getByRole("button", { name: "Commits" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Commits" }), selectedCommit);
  await user.click(screen.getByRole("button", { name: git.send }));
  const reopened = within(await screen.findByRole("dialog", { name: git.send }));
  const request = services.startWorkspaceGitHandoff.mock.calls[0]?.[1];
  expect(request?.source).toMatchObject({ runtime_id: sourceSender, project_resource_id: source.resourceId, path: source.path });
  expect(await reopened.findByText(`refs/multica/handoffs/${request?.id}`)).toBeInTheDocument();
  expect(services.startWorkspaceGitHandoff).toHaveBeenCalledTimes(1);
  expect(services.getWorkspaceGitHandoff.mock.calls.map(([ws, id]) => [ws, id]))
    .toEqual([[workspace, request?.id], [workspace, request?.id]]);

  await user.click(reopened.getByRole("button", { name: git.send_another }));
  expect(reopened.getByRole("button", { name: git.send })).toBeDisabled();
  expect(services.startWorkspaceGitHandoff).toHaveBeenCalledTimes(1);
  await user.click(reopened.getByRole("button", { name: enChat.file_creation.close }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Commits" }), otherCommit);
  await user.click(screen.getByRole("button", { name: git.send }));
  const other = within(await screen.findByRole("dialog", { name: git.send }));
  expect(other.getByText(otherCommit)).toBeInTheDocument();
  expect(other.queryByText(git.copied)).not.toBeInTheDocument();
  await user.click(other.getByRole("button", { name: enChat.file_creation.close }));

  const owner = useAuthStore.getState().user;
  if (!owner) throw new Error("Missing test account");
  act(() => useAuthStore.setState({ user: { ...owner, id: "other-account" } }));
  await user.click(await screen.findByRole("button", { name: "Commits" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Commits" }), selectedCommit);
  expect(screen.queryByRole("button", { name: git.send })).not.toBeInTheDocument();
  expect(services.getWorkspaceGitHandoff).toHaveBeenCalledTimes(2);
  expect(services.startWorkspaceGitHandoff).toHaveBeenCalledTimes(1);
});

it("recovers an admitted handoff when the panel unmounts before the start response", async () => {
  const start = Promise.withResolvers<void>();
  services.startWorkspaceGitHandoff.mockImplementation(async (_ws, request) => {
    await start.promise;
    return { id: request.id, state: "receiving" };
  });
  services.getWorkspaceGitHandoff.mockImplementation(async (_ws, id) =>
    ({ id, state: "copied", isolated_ref: `refs/multica/handoffs/${id}` }));
  const { user, dialog } = await prepareSelectedCommit();
  await user.click(dialog.getByRole("button", { name: git.send }));
  const request = services.startWorkspaceGitHandoff.mock.calls[0]?.[1];
  expect(request?.id).toBeTruthy();
  cleanup();
  await act(async () => start.resolve());
  renderPanel();
  await user.click(await screen.findByRole("button", { name: "Commits" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Commits" }), selectedCommit);
  await user.click(await screen.findByRole("button", { name: git.send }));
  const resumed = within(await screen.findByRole("dialog", { name: git.send }));
  expect(await resumed.findByText(`refs/multica/handoffs/${request?.id}`)).toBeInTheDocument();
  expect(services.startWorkspaceGitHandoff).toHaveBeenCalledTimes(1);
  expect(services.getWorkspaceGitHandoff).toHaveBeenCalledWith(workspace, request?.id, expect.any(AbortSignal));
});

it.each(["failed", "canceled"] as const)("retries a confirmed %s handoff with a new ID and the current destination HEAD", async (state) => {
  const newerTargetHead = "e".repeat(40);
  const readHistory = services.readGitHistory.getMockImplementation();
  if (!readHistory) throw new Error("Missing history fixture");
  services.readGitHistory.mockImplementation(async (input) => {
    if (input.project_resource_id === target.resourceId && services.startWorkspaceGitHandoff.mock.calls.length) {
      return { head: newerTargetHead, commits: [], next_offset: 0, has_more: false };
    }
    return readHistory(input);
  });
  services.startWorkspaceGitHandoff
    .mockImplementationOnce(async (_ws, request) => ({ id: request.id, state: state === "canceled" ? "receiving" : "failed" }))
    .mockImplementationOnce(async (_ws, request) => ({ id: request.id, state: "copied", isolated_ref: `refs/multica/handoffs/${request.id}` }));
  services.getWorkspaceGitHandoff.mockImplementation(async (_ws, id) => ({ id, state: "receiving" }));
  services.cancelWorkspaceGitHandoff.mockImplementation(async (_ws, id) => ({ id, state: "canceled" }));
  const { user, dialog } = await prepareSelectedCommit();

  await user.click(dialog.getByRole("button", { name: git.send }));
  if (state === "canceled") await user.click(await dialog.findByRole("button", { name: git.cancel }));
  expect(await dialog.findByText(git[state])).toBeInTheDocument();
  expect(await dialog.findByText(newerTargetHead)).toBeInTheDocument();
  await user.click(dialog.getByRole("button", { name: git.send }));
  expect(await dialog.findByText(git.copied)).toBeInTheDocument();
  const [first, second] = services.startWorkspaceGitHandoff.mock.calls;
  expect(first?.[1].base_oid).toBe(targetHead);
  expect(second?.[1]).toMatchObject({ base_oid: newerTargetHead, head_oid: selectedCommit });
  expect(second?.[1].id).not.toBe(first?.[1].id);
});

it.each(["an older runtime", "no registered repository"])("keeps commit inspection usable with %s and omits the handoff action", async (reason) => {
  if (reason === "an older runtime") services.listRuntimes.mockResolvedValue(runtimes([]));
  if (reason === "no registered repository") services.listProjectResources.mockResolvedValue({ resources: [
    { id: source.resourceId, workspace_id: workspace, project_id: source.projectId, resource_type: "local_directory",
      resource_ref: { local_path: source.path, daemon_id: "source" } },
  ] });
  renderPanel();
  await userEvent.setup().click(await screen.findByRole("button", { name: "Commits" }));

  expect(await screen.findByRole("option", { name: /Send this one/ })).toBeInTheDocument();
  await waitFor(() => expect(services.listRuntimes).toHaveBeenCalled());
  await waitFor(() => expect(services.listProjectResources).toHaveBeenCalledWith(source.projectId, undefined));
  expect(screen.queryByRole("button", { name: git.send })).not.toBeInTheDocument();
  expect(services.startWorkspaceGitHandoff).not.toHaveBeenCalled();
});
