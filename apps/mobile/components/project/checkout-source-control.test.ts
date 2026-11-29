// @vitest-environment node
import { Children, isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CheckoutSourceControl } from "./checkout-source-control";
import type { ProjectDirectorySource } from "@/data/project-directory";

const hooks = vi.hoisted(() => ({
  values: [] as unknown[], cursor: 0, history: vi.fn(), resetHistory: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => {
    const slot = hooks.cursor++;
    return [hooks.values[slot] ?? initial, (value: unknown) => { hooks.values[slot] = value; }];
  },
}));
vi.mock("react-native", () => ({ FlatList: "FlatList", View: "View", Pressable: "Pressable" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: vi.fn(), useInfiniteQuery: hooks.history, useQueryClient: () => ({ resetQueries: hooks.resetHistory }),
}));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("./project-directory-status", () => ({ ProjectDirectoryStatus: "ProjectDirectoryStatus" }));
vi.mock("./project-git-comparison-modal", () => ({ ProjectGitComparisonModal: "ProjectGitComparisonModal" }));
vi.mock("./project-git-handoff-modal", () => ({ ProjectGitHandoffModal: "ProjectGitHandoffModal" }));
vi.mock("./project-git-uncommitted", () => ({ ProjectGitUncommitted: "ProjectGitUncommitted" }));
vi.mock("@/data/queries/checkout-git", () => ({
  checkoutHistoryOptions: () => ({ queryKey: ["history"] }), checkoutBranchesOptions: vi.fn(),
}));

const source = {
  workspaceId: "ws", workspaceSlug: "workspace", userId: "owner", projectId: "project",
  resourceId: "resource", runtimeId: "runtime", rootPath: "/fixture/project",
} as const satisfies ProjectDirectorySource;

function renderComponent(element: unknown) {
  if (!isValidElement(element)) throw new TypeError("Expected a child component");
  const component: unknown = element.type;
  if (typeof component !== "function") throw new TypeError("Expected a functional child component");
  hooks.cursor = 0;
  return component(element.props);
}

describe("native Source Control navigation", () => {
  beforeEach(() => { hooks.values = []; hooks.cursor = 0; hooks.history.mockReset(); hooks.resetHistory.mockReset(); });

  it.each([
    [0, "git_history"],
    [1, "branches"],
    [2, "index"],
  ])("mounts only the chosen Git action, index %i", (index, action) => {
    const [tabList, read] = CheckoutSourceControl({ source }).props.children;
    expect(read).toBeNull();
    const choice = Children.toArray(tabList.props.children)[index];
    if (!isValidElement<{ onPress: () => void }>(choice)) throw new TypeError("Expected a selectable tab");

    choice.props.onPress();

    hooks.cursor = 0;
    const [, selected] = CheckoutSourceControl({ source }).props.children;
    expect(selected.props.action).toBe(action);
  });

  it("can reload healthy history without first failing a continuation", () => {
    const commit = { sha: "a".repeat(40), subject: "Selected commit" };
    hooks.history.mockReturnValue({ data: { pages: [{ commits: [commit] }] }, isFetching: false, isPaused: false });
    hooks.values = ["git_history"];
    const [, panel] = CheckoutSourceControl({ source }).props.children;
    hooks.values = [];
    const rows = renderComponent(renderComponent(panel));
    const [list] = renderComponent(rows).props.children;
    const reload = list.props.ListHeaderComponent.props.children.props.children;
    expect(reload.props.disabled).toBe(false);
    reload.props.onPress();
    expect(hooks.resetHistory).toHaveBeenCalledExactlyOnceWith({ queryKey: ["history"], exact: true });
  });

  it.each(["compare", "send"])("opens the selected commit's %s action only after its own row callback", (intent) => {
    const head = "a".repeat(40);
    hooks.history.mockReturnValue({ data: { pages: [{ commits: [{ sha: head, subject: "Selected commit" }] }] } });
    hooks.values = ["git_history"];
    const [, list] = CheckoutSourceControl({ source }).props.children;
    hooks.values = [];
    const rows = renderComponent(renderComponent(list));
    const [flatList, send, changes] = renderComponent(rows).props.children;
    expect(send).toBeNull();
    expect(changes).toBeNull();
    const row = flatList.props.renderItem({ item: rows.props.rows[0] });

    row.props.children[intent === "compare" ? 0 : 1].props.onPress();

    const [, handoff, comparison] = renderComponent(rows).props.children;
    if (intent === "compare") {
      expect(handoff).toBeNull();
      expect(comparison.props).toMatchObject({ source, selection: { kind: "commit", sha: head } });
    } else {
      expect(comparison).toBeNull();
      expect(handoff.props).toMatchObject({ source, head });
    }
  });
});
