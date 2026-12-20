// @vitest-environment jsdom
import { useChatTabProject } from "@multica/core/chat/local-directory-store";
import { render, fireEvent, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { createAuthStore, registerAuthStore } from "@multica/core/auth";
import { api } from "@multica/core/api";
import { NavigationProvider } from "../../navigation";
import { ScrollRestorationProvider } from "../../platform/scroll-restoration";
import { ChatProjectPanel } from "./chat-project-panel";
import chat from "../../locales/en/chat.json";
import common from "../../locales/en/common.json";
import projects from "../../locales/en/projects.json";
const server = vi.hoisted(() => ({
  selected: "A" as string | null,
  denied: "",
  writes: [] as (string | null)[],
  reads: [] as string[],
}));
vi.mock("@multica/core/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/api")>();
  return {
    ...actual,
    api: {
      async listChatSessionFiles(_session: string, explicit?: string) {
        if (explicit && explicit === server.denied)
          throw new actual.ApiError("Project unavailable", 404, "Not Found");
        const id = explicit || server.selected || "A";
        server.reads.push(id);
        return {
          workspace_id: "w",
          project_id: "A",
          selected_project_id: id,
          projects: ["A", "B"].map((i) => ({ id: i, title: i, role: "associated", selectable: true })),
          directories: [],
          tasks: [],
          project_tasks: [],
          attachments: [],
          repos: [],
        };
      },
      async updateChatSession(id: string, body: { selected_project_id: string | null }) {
        server.writes.push(body.selected_project_id);
        server.selected = body.selected_project_id;
        return { id, workspace_id: "w", project_id: "A", selected_project_id: server.selected };
      },
      async getProject(id: string) {
        return { id, workspace_id: "w", title: id };
      },
      async listProjectResources() {
        return [];
      },
      async listRuntimes() {
        return [];
      },
    },
  };
});
// Use a plain selector to observe the real panel's selection and invoke its own callback.
vi.mock("./chat-project-selector", () => ({
  ChatProjectSelector: ({
    selectedProjectId,
    onSelect,
  }: {
    selectedProjectId: string;
    onSelect: (id: string | null) => void;
  }) => (
    <div>
      <output data-testid="project">{selectedProjectId}</output>
      <button onClick={() => onSelect("A")}>Choose A</button>
      <button onClick={() => onSelect("B")}>Choose B</button>
      <button onClick={() => onSelect(null)}>Clear</button>
    </div>
  ),
}));
let qc: QueryClient;
beforeEach(() => {
  useChatTabProject.setState({ choices: {} });
  registerAuthStore(
    createAuthStore({ api, storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } }),
  );
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  server.selected = "A";
  server.denied = "";
  server.reads = [];
  server.writes = [];
});
afterEach(() => {
  cleanup();
  qc.clear();
});
function show(tabId: string) {
  return render(
    <QueryClientProvider client={qc}>
      <I18nProvider locale="en" resources={{ en: { chat, common, projects } }}>
        <NavigationProvider
          value={{
            push: vi.fn(),
            replace: vi.fn(),
            back: vi.fn(),
            pathname: "/chat",
            searchParams: new URLSearchParams(),
            hash: "",
            getShareableUrl: (p: string) => p,
          }}
        >
          <ScrollRestorationProvider adapter={{ tabId, get: () => undefined }}>
            <ChatProjectPanel wsId="w" sessionId="session" />
          </ScrollRestorationProvider>
        </NavigationProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}
async function settle() {
  await screen.findByTestId("project");
  await waitFor(() => expect(qc.isFetching() + qc.isMutating()).toBe(0));
}
async function choose(id: string) {
  fireEvent.click(screen.getByText("Choose " + id));
  await waitFor(() => expect(server.selected).toBe(id));
  await settle();
  await waitFor(() => expect(screen.getByTestId("project").textContent).toBe(id));
}
it("opens the chosen project inside one tab", async () => {
  show("first");
  await settle();
  expect(screen.getByTestId("project").textContent).toBe("A");
  await choose("B");
});
it("returning to the first desktop tab keeps its selection when the second browsed A", async () => {
  const first = show("first");
  await settle();
  await choose("B");
  first.unmount();
  const second = show("second");
  await settle();
  await choose("A");
  second.unmount();
  show("first");
  await settle();
  expect(server.writes).toEqual(["B", "A"]);
  expect(screen.getByTestId("project").textContent).toBe("B");
});

it("keeps the picker empty after clearing even when the server defaults to another project", async () => {
  const first = show("first");
  await settle();
  await choose("B");
  fireEvent.click(screen.getByText("Clear"));
  await waitFor(() => expect(server.selected).toBeNull());
  await settle();
  first.unmount();
  const second = show("second");
  await settle();
  await choose("B");
  second.unmount();
  show("first");
  await settle();
  expect(screen.getByTestId("project").textContent).toBe("");
});
it("discards an unavailable remembered project and lets the member pick again", async () => {
  const first = show("first");
  await settle();
  await choose("B");
  first.unmount();
  server.denied = "B";
  server.selected = "A";
  show("first");
  await waitFor(() => expect(screen.getByTestId("project").textContent).toBe(""));
  await choose("A");
});
