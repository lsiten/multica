import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { MeetingsPage } from "./meetings-page";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(() => "saved"),
}));
vi.mock("@multica/core", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/core/paths", () => ({ useWorkspacePaths: () => ({}) }));
vi.mock("@multica/core/platform", () => ({ defaultStorage: { getItem: mocks.read } }));
vi.mock("@multica/core/meetings/queries", () => ({
  meetingListOptions: () => ({ queryKey: ["meetings"], queryFn: async () => [] }),
}));
vi.mock("@multica/core/runtimes/queries", () => ({
  runtimeListOptions: () => ({ queryKey: ["runtimes"], queryFn: mocks.list }),
}));
vi.mock("@multica/core/runtimes", () => ({ runtimeDisplayLabel: () => "Voice host" }));
vi.mock("@multica/core/projects/queries", () => ({
  projectListOptions: () => ({ queryKey: ["projects"], queryFn: async () => [] }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  squadListOptions: () => ({ queryKey: ["squads"], queryFn: async () => [] }),
  memberListOptions: () => ({ queryKey: ["members"], queryFn: async () => [] }),
  agentListOptions: () => ({ queryKey: ["agents"], queryFn: async () => [] }),
}));
vi.mock("@multica/core/meetings/mutations", () => ({
  useArchiveMeeting: vi.fn(),
  useDeleteMeeting: vi.fn(),
  useDownloadMeetingFile: vi.fn(),
  useSendMeetingToAgent: vi.fn(),
  useUpdateMeeting: vi.fn(),
}));
vi.mock("../i18n", () => ({ useT: () => ({ t: () => "Meetings" }) }));
vi.mock("../navigation", () => ({ useNavigation: () => ({}) }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: () => "user" }));
vi.mock("../voice/voice-routing", () => ({
  useVoiceWorkspace: () => null,
  useVoiceRoute: () => null,
  VoiceDestinationProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../chat/components/meeting-recorder", () => ({
  MeetingRecorder: ({ runtimeId }: { runtimeId?: string }) => <output>{runtimeId}</output>,
}));

it("preserves the saved runtime until a cold catalog has resolved", async () => {
  const client = new QueryClient();
  mocks.list.mockResolvedValue([{ id: "saved", status: "online" }]);
  render(
    <QueryClientProvider client={client}>
      <MeetingsPage />
    </QueryClientProvider>,
  );
  await screen.findByText("Voice host");
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("saved"));
});
