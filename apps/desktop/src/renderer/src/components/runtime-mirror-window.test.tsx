import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeMirrorApp } from "./runtime-mirror-window";

const state = vi.hoisted(() => ({
  account: "member",
  workspaces: [{ id: "ws", slug: "team" }],
  close: vi.fn(),
  reportAuthSession: vi.fn(),
}));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (value: { user: { id: string }; status: string }) => unknown) =>
    selector({ user: { id: state.account }, status: "authenticated" }),
}));
vi.mock("@multica/core/workspace", () => ({
  useWorkspaceList: () => ({ ready: true, workspaces: state.workspaces }),
}));
vi.mock("@multica/core/runtimes", () => ({
  runtimeListOptions: () => ({
    queryKey: ["runtime-list"],
    queryFn: async () => [{ id: "runtime", workspace_id: "ws" }],
  }),
  runtimeDisplayLabel: () => "Runtime",
}));
vi.mock("@multica/core/platform", () => ({
  CoreProvider: ({ children }: { children: ReactNode }) => children,
  setCurrentWorkspace: vi.fn(),
}));
vi.mock("@multica/core/i18n", () => ({ pickLocale: () => "en" }));
vi.mock("@multica/views/platform", () => ({ DragStrip: () => null }));
vi.mock("@multica/views/locales", () => ({ RESOURCES: { en: {} } }));
vi.mock("@multica/views/i18n", () => ({ useT: () => ({ t: () => "Mirror" }) }));
vi.mock("@multica/ui/components/common/theme-provider", () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../platform/i18n-adapter", () => ({ createDesktopLocaleAdapter: () => ({}) }));
vi.mock("@multica/views/runtimes/mirror", () => ({
  MirrorPlatformProvider: ({ children }: { children: ReactNode }) => children,
  MirrorSurface: () => <span>Viewer</span>,
}));
vi.mock("@multica/views/voice", async () => {
  const { useWorkspaceSlug } = await import("@multica/core/paths");
  return {
    VoiceWorkspaceProvider: ({ children }: { children: ReactNode }) =>
      <section aria-label={useWorkspaceSlug() ?? "missing"}>{children}</section>,
    VoiceWorkspaceWords: () => <span>Vocabulary</span>,
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  state.account = "member";
  vi.clearAllMocks();
});

it("scopes voice routing and vocabulary to the verified mirror account and workspace", async () => {
  vi.stubGlobal("runtimeMirrorAPI", {
    context: { scope: { workspaceId: "ws", accountId: "member", runtimeId: "runtime", backendIdentity: "https://example.test" } },
    runtimeConfig: { apiUrl: "https://example.test", wsUrl: "wss://example.test" },
    close: state.close, reportAuthSession: state.reportAuthSession,
  });
  const client = new QueryClient();
  const view = () => <QueryClientProvider client={client}><RuntimeMirrorApp /></QueryClientProvider>;
  const { rerender } = render(view());
  const voice = await screen.findByRole("region", { name: "team" });
  expect(voice.contains(screen.getByText("Vocabulary"))).toBe(true);
  expect(voice.contains(screen.getByText("Viewer"))).toBe(true);
  state.account = "another";
  rerender(view());
  expect(screen.queryByText("Viewer")).toBeNull();
  expect(screen.queryByText("Vocabulary")).toBeNull();
  expect(state.close).toHaveBeenCalledOnce();
  client.clear();
});
