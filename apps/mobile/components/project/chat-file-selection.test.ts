// @vitest-environment node
// Headless callbacks and props, following the native chat actions tests. No native rendering.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { it, expect, vi } from "vitest";
import { ChatScopeFields } from "@/components/chat/chat-scope-fields";
import { ProjectFilePreview } from "@/components/project/project-file-preview";
import { resolveChatExecutionScope, selectChatExecutionContext } from "@multica/core/chat/execution-scope";
import type { Project, Squad } from "@multica/core/types";
const f = vi.hoisted(() => ({
  quote: vi.fn((..._args: unknown[]) => true),
  first: {
    text: "intro paragraph\nselected words\ntrailing paragraph",
    downloadPin: { fileId: "file" },
    size: 60,
    has_more: false,
  },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (init: unknown) => [init, vi.fn()],
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("react-native", () => ({
  TextInput: "TextInput",
  Pressable: "Pressable",
  View: "View",
  ScrollView: "ScrollView",
  Modal: "Modal",
  Alert: { alert: vi.fn() },
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: "SafeAreaProvider",
  SafeAreaView: "SafeAreaView",
}));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/text-field", () => ({ TextField: "TextField" }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (x: string) => x }) }));
vi.mock("@/data/queries/runtimes", () => ({ runtimeListOptions: () => ({ hosts: true }) }));
vi.mock("@/data/queries/project-directory", () => ({ directoryPreviewOptions: () => ({ preview: true }) }));
vi.mock("@/data/queries/project-file-preview-ranges", () => ({
  projectFilePreviewRangesOptions: () => ({}),
  nextWorkspacePreviewOffset: () => undefined,
}));
vi.mock("@/data/stores/chat-references", () => ({ quoteFile: f.quote }));
vi.mock("@/data/workspace-review-metadata", () => ({ supportsWorkspacePreviewRanges: () => false }));
vi.mock("@/components/project/project-directory-status", () => ({ ProjectDirectoryStatus: "Status" }));
vi.mock("@/components/project/project-file-download-action", () => ({
  ProjectFileDownloadAction: "Download",
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (arg: { preview?: boolean }) => ({ data: arg.preview ? f.first : [] }),
  useInfiniteQuery: () => ({ data: { pages: [] }, isFetching: false }),
}));
type Props = {
  children?: ReactNode;
  readOnly?: boolean;
  variant?: string;
  onPress: () => void;
  onSelectionChange: (e: { nativeEvent: { selection: { start: number; end: number } } }) => void;
};
function all(root: ReactNode): ReactElement<Props>[] {
  if (!isValidElement<Props>(root)) return [];
  return [root, ...Children.toArray(root.props.children).flatMap(all)];
}
const projects = [
  { id: "A", title: "First" },
  { id: "B", title: "Second" },
] as Project[];
const squads = [
  { id: "both", name: "Both" },
  { id: "onlyB", name: "Second only" },
] as Squad[];
const scope = {
  requires_project: true,
  project_ids: ["A", "B"],
  squads: [
    { id: "both", project_ids: ["A", "B"] },
    { id: "onlyB", project_ids: ["B"] },
  ],
};
function state(projectId: string | null, squadId: string | null) {
  const possible = resolveChatExecutionScope({ projects, squads, scope, selectedSquadId: squadId });
  return {
    ...possible,
    ...selectChatExecutionContext(possible, { bound: false, loaded: true, projectId, squadId }),
    key: "key",
    loaded: true,
  };
}
function change(index: number) {
  let value = state("A", null);
  const tree = ChatScopeFields({
    scope: value as Parameters<typeof ChatScopeFields>[0]["scope"],
    setChoice: (c) => (value = state(c.projectId, c.squadId)),
  });
  const row = all(tree).filter((n) => n.type === "Pressable")[index];
  row!.props.onPress();
  return { projectId: value.projectId, blocked: value.blocked };
}
it("project A is preserved when the selected squad includes it", () => {
  expect(change(0)).toEqual({ projectId: "A", blocked: false });
});
it("project A remains blocked for confirmation when only project B is available", () => {
  expect(change(1)).toEqual({ projectId: "A", blocked: true });
});
function preview() {
  f.quote.mockClear();
  return all(
    ProjectFilePreview({
      source: {
        userId: "user",
        workspaceId: "w",
        runtimeId: "r",
        resourceId: "resource",
        rootPath: "/project",
        chatSessionId: "s",
        workspaceSlug: "sample",
        projectId: "A",
      },
      path: "example.txt",
      onClose: vi.fn(),
    }),
  );
}
it("whole file quoting works when no text is selected", () => {
  const nodes = preview();
  nodes.find((n) => n.type === "Button" && n.props.variant === "secondary")!.props.onPress();
  expect(f.quote).toHaveBeenCalledWith(expect.anything(), f.first.downloadPin, f.first.text, false);
});
it("the quote action respects an explicit highlighted range", () => {
  const nodes = preview();
  const selectable = nodes.find(
    (n) => n.type === "TextInput" && n.props.readOnly && n.props.onSelectionChange,
  );
  const start = f.first.text.indexOf("selected words");
  selectable!.props.onSelectionChange?.({
    nativeEvent: { selection: { start, end: start + "selected words".length } },
  });
  nodes.find((n) => n.type === "Button" && n.props.variant === "secondary")!.props.onPress();
  expect(f.quote.mock.calls[0]?.slice(2)).toEqual(["selected words", true]);
});
