// @vitest-environment node
import { Children, isValidElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectFileActionMenu } from "./project-file-action-menu";
import type { HandoffSelection } from "@/data/project-handoff";

const state = vi.hoisted(() => ({ open: false, query: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: () => [state.open, (open: boolean) => { state.open = open; }],
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: state.query }));
vi.mock("@/data/queries/runtimes", () => ({ runtimeListOptions: () => ({ queryKey: ["runtimes"] }) }));
vi.mock("@/data/queries/project-directory", () => ({ directoryRowIdentityOptions: () => ({ queryKey: ["item"] }) }));
vi.mock("@/data/project-handoff-attempt", () => ({
  projectHandoffKey: () => "pending",
  useProjectHandoffAttempts: () => false,
}));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: "DropdownMenu", DropdownMenuContent: "DropdownMenuContent", DropdownMenuItem: "DropdownMenuItem",
  DropdownMenuLabel: "DropdownMenuLabel", DropdownMenuTrigger: "DropdownMenuTrigger",
}));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

const file = {
  source: { workspaceId: "ws", workspaceSlug: "ws", userId: "actor", projectId: "project", rootPath: "/fixture",
    resourceId: "42bb8edb-72ed-41df-ae33-b744e9791b2d", runtimeId: "736449c7-803c-4fe9-9223-ff719b4b0438" },
  path: "note.txt", directory: false, fileId: "459c2d4c-263f-4b3a-abd2-a55a3805a58c",
} as const satisfies Omit<HandoffSelection, "intent">;

beforeEach(() => {
  state.open = false;
  state.query.mockReset().mockReturnValue({ data: [{
    daemon_id: "host", id: file.source.runtimeId, status: "online", runtime_mode: "local",
    workspace_id: file.source.workspaceId, owner_id: file.source.userId,
    metadata: { capabilities: ["workspace-transfer-download-v1"] },
  }] });
});

it.each(["browsing runtime", "compatible alias"] as const)("offers supported copy from the %s when the menu opens", (sender) => {
  if (sender === "compatible alias") {
    const browsing = {
      daemon_id: "host", id: file.source.runtimeId, status: "online", runtime_mode: "local",
      workspace_id: file.source.workspaceId, owner_id: file.source.userId, metadata: { capabilities: [] },
    };
    state.query.mockReturnValue({ data: [browsing, {
      ...browsing, id: "c1dbdf40-3a09-446c-925d-34b9934301bf",
      metadata: { capabilities: ["workspace-local-handoff-v1"] },
    }] });
  }
  const onHandoff = vi.fn();
  const props = { file, canManage: true, onHandoff };
  const closed = ProjectFileActionMenu(props);
  if (!closed) throw new TypeError("Expected the file's action menu");
  expect(state.query).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));

  closed.props.onOpenChange(true);
  const opened = ProjectFileActionMenu(props);
  if (!opened) throw new TypeError("Expected the opened action menu");
  expect(state.query).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
  const contents = opened.props.children[1];
  const commands = Children.toArray(contents.props.children);

  expect(commands).toHaveLength(1);
  const copy = commands[0];
  if (!isValidElement<{ onPress: () => void }>(copy)) throw new TypeError("Expected a Copy action");
  copy.props.onPress();
  expect(onHandoff).toHaveBeenCalledExactlyOnceWith({ ...file, intent: "copy" });
});
