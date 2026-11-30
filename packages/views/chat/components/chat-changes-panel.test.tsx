// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PagedReviewInput } from "@multica/core/types/local-review-pages";
import { renderWithI18n } from "../../test/i18n";
import { reviewFileFixture, reviewManifestFixture } from "../../test/local-review-pages";
import { ChatChangesPanel } from "./chat-changes-panel";
import { refreshWorkspaceDirectoryChanges } from "./workspace-directory-changes";
import { GitChangesPanel } from "../../issues/components/git-changes-panel";

const waitForPeer = { waitForGitPeer: true } as const;
const pages = vi.hoisted(() => ({ readReviewRepositories: vi.fn(), readGitBranches: vi.fn(), readGitManifest: vi.fn(), readReviewManifest: vi.fn(), readReviewFile: vi.fn(), readGitHistory: vi.fn(), readLocalIndex: vi.fn() }));
const auth = vi.hoisted(() => ({ user: { id: "account" } }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: (selector: (state: typeof auth) => unknown) => selector(auth) }));
vi.mock("../../platform/local-review-pages", () => pages);
const request = { task_id: "task", workspace_id: "ws", runtime_id: "runtime", path: "/repo", target: "main" };
const index = { kind: "index", version_id: "a".repeat(64), unstaged_version_id: "b".repeat(64), staged_version_id: "c".repeat(64), status: { branch: "feature", head: "1".repeat(40), index_id: "d".repeat(64), files: [
  { path: "entry.ts", unstaged: true, staged: false, index_code: " ", working_code: "M" },
  { path: "staged.ts", unstaged: false, staged: true, index_code: "A", working_code: " " },
] } };
const metadata = { kind: "index", status: index.status };
function indexFixture(input: PagedReviewInput) {
  if (input.index_side === "unstaged") return { ...metadata, unstaged_version_id: index.unstaged_version_id };
  if (input.index_side === "staged") return { ...metadata, staged_version_id: index.staged_version_id };
  return metadata;
}
function panel(input = request, client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })) { return <QueryClientProvider client={client}><ChatChangesPanel request={input} onChanged={vi.fn()} onInvalidBinding={vi.fn()} /></QueryClientProvider>; }
beforeEach(() => {
  auth.user.id = "account";
  vi.clearAllMocks();
  pages.readReviewRepositories.mockImplementation(async (input: PagedReviewInput) => ({ repositories: [input.path] }));
  pages.readGitBranches.mockResolvedValue({ branches: ["main", "release"] });
  pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput) => indexFixture(input));
  pages.readReviewManifest.mockImplementation(async (input: PagedReviewInput) => reviewManifestFixture(input));
  pages.readGitManifest.mockImplementation(async (input: PagedReviewInput) => reviewManifestFixture(input));
  pages.readReviewFile.mockImplementation(async (input: PagedReviewInput) => reviewFileFixture(input, `bytes:${input.path}`));
  pages.readGitHistory.mockResolvedValue({ commits: [{ sha: "9".repeat(40), subject: "Selected change" }], next_offset: 1, has_more: false });
});
afterEach(cleanup);

describe("workspace Git panel", () => {
  it("allows retrying branch discovery in place after a runtime error", async () => {
    pages.readGitBranches.mockRejectedValueOnce(new Error("directory runtime is offline"));
    renderWithI18n(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Branch diff" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The runtime is offline");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("option", { name: "release" })).toBeInTheDocument();
  });

  it("refreshes working status after an affected file mutation without reading another workspace or patch", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const other = { ...request, workspace_id: "other-workspace" };
    renderWithI18n(<>{panel(request, client)}{panel(other, client)}</>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "entry.ts" })).toHaveLength(2));
    pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput) =>
      input.workspace_id === request.workspace_id
        ? { ...metadata, status: { ...metadata.status, files: [{ ...metadata.status.files[0], path: "renamed.ts" }] } }
        : indexFixture(input));

    await act(() => refreshWorkspaceDirectoryChanges(client, request.workspace_id, [{
      path: request.path, runtime_id: request.runtime_id, paths: ["entry.ts", "renamed.ts"],
    }]));

    expect(await screen.findByRole("button", { name: "renamed.ts" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "entry.ts" })).toHaveLength(1);
    expect(pages.readLocalIndex).toHaveBeenCalledTimes(3);
    expect(pages.readGitHistory).not.toHaveBeenCalled();
    expect(pages.readReviewFile).not.toHaveBeenCalled();
    expect(pages.readReviewRepositories).toHaveBeenCalledTimes(2);
  });

  it("opens uncommitted metadata and requests a pinned patch only after choosing a file", async () => {
    renderWithI18n(panel());
    const file = await screen.findByRole("button", { name: "entry.ts" });
    expect(pages.readLocalIndex).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...request, scope: "checkout", index_side: "overview" }), expect.any(AbortSignal), waitForPeer);
    expect(pages.readReviewManifest).not.toHaveBeenCalled();
    expect(pages.readReviewFile).not.toHaveBeenCalled();
    fireEvent.click(file);
    expect(await screen.findByText("bytes:/repo")).toBeInTheDocument();
    expect(pages.readLocalIndex).toHaveBeenNthCalledWith(2, expect.objectContaining({ ...request, scope: "checkout", index_side: "unstaged", file_path: "entry.ts", index_id: index.status.index_id, head: index.status.head, branch: index.status.branch }), expect.any(AbortSignal), waitForPeer);
    expect(pages.readReviewFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      scope: "checkout", path: "/repo", runtime_id: "runtime", file_path: "entry.ts", version_id: index.unstaged_version_id, target: index.status.branch,
    }), expect.any(AbortSignal), waitForPeer);
    expect(screen.getByRole("button", { name: "Uncommitted" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: /commit changes|submit|approve|merge|stage file/i })).not.toBeInTheDocument();
    expect(pages.readGitManifest).not.toHaveBeenCalled();
    expect(pages.readGitBranches).not.toHaveBeenCalled();
  });
  it("switches tabs from shared metadata and cancels the previous file capture", async () => {
    const unstaged = Promise.withResolvers<typeof metadata & { readonly unstaged_version_id: string }>();
    let canceled: AbortSignal | undefined;
    pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput, signal: AbortSignal) => {
      if (input.index_side === "unstaged") {
        canceled = signal;
        return unstaged.promise;
      }
      return indexFixture(input);
    });
    pages.readReviewFile.mockImplementation(async (input: PagedReviewInput) => reviewFileFixture(input,
      input.version_id === index.unstaged_version_id ? "+working edit" : "+indexed edit"));

    renderWithI18n(panel());
    expect(await screen.findByRole("button", { name: "entry.ts" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Staged" }));
    expect(screen.getByRole("button", { name: "staged.ts" })).toBeInTheDocument();
    expect(pages.readLocalIndex).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Unstaged" }));
    fireEvent.click(screen.getByRole("button", { name: "entry.ts" }));
    await waitFor(() => expect(canceled).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Staged" }));
    expect(canceled?.aborted).toBe(true);
    await act(async () => { unstaged.resolve({ ...metadata, unstaged_version_id: index.unstaged_version_id }); });
    expect(pages.readReviewFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "staged.ts" }));
    expect(await screen.findByText("+indexed edit")).toBeInTheDocument();
    expect(screen.queryByText("+working edit")).not.toBeInTheDocument();
    expect(pages.readLocalIndex).toHaveBeenNthCalledWith(3, expect.objectContaining({ index_side: "staged", file_path: "staged.ts" }), expect.any(AbortSignal), waitForPeer);
  });
  it.each([undefined, "invalid checkout index side", "Error invoking remote method 'daemon:read-local-review-page': Error: invalid checkout index side\n"])(
    "reuses a legacy index snapshot only after the user selects a file (%s)", async (rejection) => {
      pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput) => {
        if (rejection && input.index_side === "overview") throw new Error(rejection);
        return index;
      });
      renderWithI18n(panel());
      const file = await screen.findByRole("button", { name: "entry.ts" });
      expect(pages.readReviewFile).not.toHaveBeenCalled();
      fireEvent.click(file);
      expect(await screen.findByText("bytes:/repo")).toBeInTheDocument();
      expect(pages.readLocalIndex).toHaveBeenCalledTimes(rejection ? 2 : 1);
      expect(pages.readReviewFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ version_id: index.unstaged_version_id, file_path: "entry.ts" }), expect.any(AbortSignal), waitForPeer);
    },
  );
  it("refreshes the file list without retaining a patch from before a working-file edit", async () => {
    let version = index.unstaged_version_id;
    pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput) =>
      input.index_side === "unstaged" ? { ...metadata, unstaged_version_id: version } : metadata);
    pages.readReviewFile.mockImplementation(async (input: PagedReviewInput) =>
      reviewFileFixture(input, input.version_id === index.unstaged_version_id ? "+original working edit" : "+updated working edit"));
    renderWithI18n(panel());
    fireEvent.click(await screen.findByRole("button", { name: "entry.ts" }));
    expect(await screen.findByText("+original working edit")).toBeInTheDocument();

    version = "f".repeat(64);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "entry.ts" })).toBeEnabled());
    expect(screen.queryByText("+original working edit")).not.toBeInTheDocument();
    expect(pages.readReviewFile).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "entry.ts" }));
    expect(await screen.findByText("+updated working edit")).toBeInTheDocument();
    expect(pages.readReviewFile).toHaveBeenCalledTimes(2);
  });
  it("keeps the staged rename source available as a separate explicit patch selection", async () => {
    pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput) => ({
      ...indexFixture(input), status: { ...index.status, files: [{
        path: "renamed.ts", old_path: "original.ts", staged: true, unstaged: false, index_code: "R", working_code: " ",
      }] },
    }));
    renderWithI18n(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Staged" }));
    expect(screen.getByRole("button", { name: "original.ts → renamed.ts" })).toBeInTheDocument();
    expect(pages.readReviewFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "original.ts" }));
    expect(await screen.findByText("bytes:/repo")).toBeInTheDocument();
    expect(pages.readReviewFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      file_path: "original.ts", version_id: index.staged_version_id,
    }), expect.any(AbortSignal), waitForPeer);
  });
  it("compares only returned refs and opens selected commit diff", async () => {
    renderWithI18n(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Branch diff" }));
    await waitFor(() => expect(pages.readGitManifest).toHaveBeenCalledWith(expect.objectContaining({ scope: "checkout", git_scope: "branch", target: "main" }), expect.any(AbortSignal), waitForPeer));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "release" } });
    await waitFor(() => expect(pages.readGitManifest).toHaveBeenCalledWith(expect.objectContaining({ target: "release" }), expect.any(AbortSignal), waitForPeer));
    fireEvent.click(screen.getByRole("button", { name: "Commits" }));
    expect(await screen.findByRole("option", { name: /Selected change/ })).toBeInTheDocument();
    await waitFor(() => expect(pages.readGitManifest).toHaveBeenCalledWith(expect.objectContaining({ git_scope: "commit", commit_sha: "9".repeat(40), target: "" }), expect.any(AbortSignal), waitForPeer));
  });
  it.each([["Branch diff", "branch"], ["Commits", "commit"]])(
    "loads %s comparison paths before pinning the selected file", async (scopeLabel, gitScope) => {
      const parentId = "1".repeat(64);
      const selectedId = "2".repeat(64);
      const otherId = "3".repeat(64);
      const target = gitScope === "branch" ? request.target : "";
      const original = reviewManifestFixture({ ...request, target, version_id: parentId }, "skipped.txt");
      const selectedFile = { ...original.page.files[0], path: "chosen.txt" };
      const parent = {
        ...original, git_metadata_only: true,
        header: { ...original.header, target, committed: true, commit_only: gitScope === "commit" },
        page: { ...original.page, files: [...original.page.files, selectedFile], total_files: 2, next_offset: 2 },
      };
      pages.readGitManifest.mockImplementation(async (input: PagedReviewInput) => {
        if (!input.version_id && input.git_metadata_only && input.git_scope === gitScope) return parent;
        if (input.version_id === parentId && (input.file_path === "chosen.txt" || input.file_path === "skipped.txt")) {
          const id = input.file_path === "chosen.txt" ? selectedId : otherId;
          const leaf = reviewManifestFixture({ ...input, version_id: id }, input.file_path);
          return { ...leaf, header: parent.header, parent_version_id: parentId };
        }
        throw new Error("Unexpected comparison read");
      });
      pages.readReviewFile.mockImplementation(async (input: PagedReviewInput) => reviewFileFixture(input, `patch:${input.version_id}`));
      renderWithI18n(panel());
      fireEvent.click(await screen.findByRole("button", { name: scopeLabel }));
      const browser = within(await screen.findByRole("navigation", { name: "Files" }));
      const choice = browser.getByRole("button", { name: /chosen.txt/ });
      expect(pages.readGitManifest).toHaveBeenCalledTimes(1);
      expect(pages.readReviewFile).not.toHaveBeenCalled();

      fireEvent.click(choice);
      expect(await screen.findByText(`patch:${selectedId}`)).toBeInTheDocument();
      expect(pages.readGitManifest).toHaveBeenNthCalledWith(2, expect.objectContaining({ version_id: parentId, file_path: "chosen.txt" }), expect.any(AbortSignal), waitForPeer);
      expect(pages.readReviewFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ version_id: selectedId, file_path: "chosen.txt" }), expect.any(AbortSignal), waitForPeer);
      fireEvent.click(browser.getByRole("button", { name: /skipped.txt/ }));
      expect(await screen.findByText(`patch:${otherId}`)).toBeInTheDocument();
      fireEvent.click(choice);
      expect(await screen.findByText(`patch:${selectedId}`)).toBeInTheDocument();
      expect(pages.readGitManifest).toHaveBeenCalledTimes(3);
    },
  );
  it("waits for explicit selection before reading a legacy comparison patch", async () => {
    renderWithI18n(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Branch diff" }));
    const browser = within(await screen.findByRole("navigation", { name: "Files" }));
    expect(pages.readReviewFile).not.toHaveBeenCalled();
    fireEvent.click(browser.getByRole("button", { name: /entry.ts/ }));
    expect(await screen.findByText("bytes:/repo")).toBeInTheDocument();
    expect(pages.readGitManifest).toHaveBeenCalledTimes(1);
    expect(pages.readReviewFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file_path: "entry.ts" }), expect.any(AbortSignal), waitForPeer);
  });
  it("ignores a delayed repository response after switching directories", async () => {
    const pending = Promise.withResolvers<typeof metadata>();
    pages.readLocalIndex.mockImplementation(async (input: PagedReviewInput) => input.path === "/repo" ? pending.promise : indexFixture(input));
    const view = renderWithI18n(panel());
    await waitFor(() => expect(pages.readLocalIndex).toHaveBeenCalled());
    view.rerender(panel({ ...request, path: "/other", runtime_id: "other-runtime" }));
    fireEvent.click(await screen.findByRole("button", { name: "entry.ts" }));
    expect(await screen.findByText("bytes:/other")).toBeInTheDocument();
    await act(async () => { pending.resolve(metadata); });
    expect(screen.queryByText("bytes:/repo")).not.toBeInTheDocument();
    expect(screen.getByText("other-runtime")).toBeInTheDocument();
  });
  it("shows read errors without stale files", async () => {
    pages.readLocalIndex.mockRejectedValue(new Error("runtime offline"));
    renderWithI18n(panel());
    expect(await screen.findByRole("alert")).toHaveTextContent("runtime offline");
    expect(screen.queryByText("bytes:/repo")).not.toBeInTheDocument();
  });
});

it("switches repositories without carrying a diff or comparison target", async () => {
  pages.readReviewRepositories.mockResolvedValue({ repositories: ["/repo", "/other"] });
  renderWithI18n(panel());
  fireEvent.click(await screen.findByRole("button", { name: "entry.ts" }));
  expect(await screen.findByText("bytes:/repo")).toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Repository" }), { target: { value: "/other" } });
  fireEvent.click(await screen.findByRole("button", { name: "entry.ts" }));
  expect(await screen.findByText("bytes:/other")).toBeInTheDocument();
  expect(screen.queryByText("bytes:/repo")).not.toBeInTheDocument();
  expect(pages.readLocalIndex).toHaveBeenCalledWith(expect.objectContaining({ path: "/other", target: "", scope: "checkout" }), expect.any(AbortSignal), waitForPeer);
});

it.each(["account", "runtime"] as const)("reuses a discovered repository on reopen but not for another %s", async (scope) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = renderWithI18n(panel(request, client));
  await screen.findByRole("button", { name: "entry.ts" });
  first.unmount();
  const second = renderWithI18n(panel(request, client));
  await screen.findByRole("button", { name: "entry.ts" });
  expect(pages.readReviewRepositories).toHaveBeenCalledTimes(1);
  expect(pages.readLocalIndex).toHaveBeenCalledTimes(1);
  second.unmount();
  if (scope === "account") auth.user.id = "other-account";
  const next = scope === "runtime" ? { ...request, runtime_id: "other-runtime" } : request;
  const other = renderWithI18n(panel(next, client));
  expect(await screen.findByRole("button", { name: "entry.ts" })).toBeInTheDocument();
  expect(pages.readReviewRepositories).toHaveBeenCalledTimes(2);
  expect(pages.readLocalIndex).toHaveBeenCalledTimes(2);
  other.unmount();
  client.clear();
});

it("reuses branch and commit metadata when switching tabs and still refreshes the branch comparison", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  pages.readGitManifest.mockImplementation(async (input: PagedReviewInput) => ({
    ...reviewManifestFixture(input), git_metadata_only: true,
  }));
  const view = renderWithI18n(panel(request, client));
  await screen.findByRole("button", { name: "entry.ts" });

  fireEvent.click(screen.getByRole("button", { name: "Branch diff" }));
  await screen.findByRole("button", { name: /entry.ts/ });
  fireEvent.click(screen.getByRole("button", { name: "Commits" }));
  await screen.findByRole("button", { name: /entry.ts/ });
  fireEvent.click(screen.getByRole("button", { name: "Branch diff" }));
  await screen.findByRole("button", { name: /entry.ts/ });
  expect(pages.readGitBranches).toHaveBeenCalledTimes(1);
  expect(pages.readGitManifest).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(pages.readGitManifest).toHaveBeenCalledTimes(3));
  await screen.findByRole("button", { name: /entry.ts/ });
  fireEvent.click(screen.getByRole("button", { name: "Commits" }));
  await screen.findByRole("button", { name: /entry.ts/ });
  expect(pages.readGitManifest).toHaveBeenCalledTimes(3);
  expect(pages.readReviewFile).not.toHaveBeenCalled();
  view.unmount();
  client.clear();
});

it("fetches a comparison and its selected file again for a different account", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const open = () => renderWithI18n(<QueryClientProvider client={client}>
    <GitChangesPanel request={request} initialScope="branch" />
  </QueryClientProvider>);
  pages.readGitManifest.mockImplementation(async (input: PagedReviewInput) => ({
    ...reviewManifestFixture(input), git_metadata_only: !input.file_path,
  }));
  pages.readReviewFile.mockImplementation(async (input: PagedReviewInput) =>
    reviewFileFixture(input, `patch:${auth.user.id}`));

  const first = open();
  fireEvent.click(await screen.findByRole("button", { name: /entry.ts/ }));
  expect(await screen.findByText("patch:account")).toBeInTheDocument();
  first.unmount();

  auth.user.id = "other-account";
  const second = open();
  const file = await screen.findByRole("button", { name: /entry.ts/ });
  expect(screen.queryByText("patch:account")).not.toBeInTheDocument();
  expect(pages.readReviewFile).toHaveBeenCalledTimes(1);
  fireEvent.click(file);
  expect(await screen.findByText("patch:other-account")).toBeInTheDocument();
  expect(pages.readGitBranches).toHaveBeenCalledTimes(2);
  expect(pages.readGitManifest.mock.calls.filter(([input]) => !!input.file_path)).toHaveLength(2);
  second.unmount();
  client.clear();
});

it("checks for a newly initialized repository when reopening an empty Git panel", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  pages.readReviewRepositories.mockResolvedValueOnce({ repositories: [] });
  const first = renderWithI18n(panel(request, client));
  await screen.findByText("No Git repository or comparison ref is available.");
  first.unmount();
  const second = renderWithI18n(panel(request, client));
  expect(await screen.findByRole("button", { name: "entry.ts" })).toBeInTheDocument();
  expect(pages.readReviewRepositories).toHaveBeenCalledTimes(2);
  second.unmount();
  client.clear();
});

it("reads commit history without a comparison branch", async () => {
  pages.readGitBranches.mockResolvedValue({ branches: [] });
  renderWithI18n(panel());
  fireEvent.click(await screen.findByRole("button", { name: "Commits" }));
  expect(await screen.findByRole("option", { name: /Selected change/ })).toBeInTheDocument();
  expect(pages.readGitHistory).toHaveBeenCalledWith(expect.objectContaining({ scope: "checkout" }), expect.any(AbortSignal), waitForPeer);
});

it.each([
  ["directory runtime is offline", "The runtime is offline"],
  ["directory runtime unavailable", "you no longer have access"],
  ["checkout directory is unavailable", "work directory is no longer available"],
  ["select the repository root", "No Git repository"],
])("distinguishes %s", async (message, visible) => {
  pages.readReviewRepositories.mockRejectedValue(new Error(message));
  renderWithI18n(panel());
  expect(await screen.findByRole("alert")).toHaveTextContent(visible);
  expect(pages.readLocalIndex).not.toHaveBeenCalled();
});

it("keeps the narrow chat file list available while inspecting a patch", async () => {
  renderWithI18n(panel());
  expect(await screen.findByRole("navigation", { name: "Files" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "entry.ts" }));
  expect(await screen.findByText("bytes:/repo")).toBeInTheDocument();
  expect(screen.getByRole("navigation", { name: "Files" })).toBeInTheDocument();
});

it("loads history without preparing working snapshots and refreshes from the latest head", async () => {
  const firstHead = "1".repeat(40);
  pages.readGitHistory
    .mockResolvedValueOnce({ head: firstHead, commits: [{ sha: firstHead, subject: "Original head" }], next_offset: 1, has_more: true })
    .mockResolvedValueOnce({ head: firstHead, commits: [{ sha: "2".repeat(40), subject: "Earlier commit" }], next_offset: 2, has_more: false })
    .mockResolvedValueOnce({ head: "3".repeat(40), commits: [{ sha: "3".repeat(40), subject: "New head" }], next_offset: 1, has_more: false });
  renderWithI18n(<QueryClientProvider client={new QueryClient()}><GitChangesPanel request={request} initialScope="commits" /></QueryClientProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "Load more commits" }));
  expect(await screen.findByRole("option", { name: /Earlier commit/ })).toBeInTheDocument();
  expect(pages.readGitHistory).toHaveBeenNthCalledWith(2, expect.objectContaining({ head: firstHead, offset: 1 }), expect.any(AbortSignal), waitForPeer);
  expect(pages.readGitBranches).not.toHaveBeenCalled();
  expect(pages.readLocalIndex).not.toHaveBeenCalled();

  fireEvent.change(screen.getByRole("combobox", { name: "Commits" }), { target: { value: "2".repeat(40) } });
  await waitFor(() => expect(pages.readGitManifest).toHaveBeenLastCalledWith(expect.objectContaining({ commit_sha: "2".repeat(40) }), expect.any(AbortSignal), waitForPeer));

  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByRole("option", { name: /New head/ })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: /Earlier commit/ })).not.toBeInTheDocument();
  expect(pages.readGitHistory).toHaveBeenNthCalledWith(3, expect.objectContaining({ offset: 0 }), expect.any(AbortSignal), waitForPeer);
});
