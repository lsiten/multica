import { screen } from "@testing-library/react";
import { renderWithI18n } from "../../test/i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useQuery } from "@tanstack/react-query";
import { RequirementBadge, TopLevelTaskBadge } from "./requirement-badge";

vi.mock("@tanstack/react-query", () => ({
  useQuery: vi.fn(),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "workspace-1",
}));

vi.mock("@multica/core/issues/queries", () => ({
  requirementOptions: (_wsId: string, issueId: string) => ({
    queryKey: ["requirement", issueId],
  }),
}));

const mockUseQuery = vi.mocked(useQuery);

describe("RequirementBadge", () => {
  beforeEach(() => {
    mockUseQuery.mockReset().mockImplementation(() => ({
      data: null,
    }) as ReturnType<typeof useQuery>);
  });

  it("renders the requirement marker for a kind=requirement issue", () => {
    renderWithI18n(
      <RequirementBadge issue={{ id: "issue-1", kind: "requirement" } as never} />,
    );
    expect(screen.getByText("R")).toBeInTheDocument();
    expect(mockUseQuery).not.toHaveBeenCalled();
  });

  it("renders nothing for an ordinary (task) issue", () => {
    const { container } = renderWithI18n(
      <RequirementBadge issue={{ id: "issue-2", kind: "task" } as never} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("surfaces the confirmed lifecycle when asked", () => {
    mockUseQuery.mockImplementation(() => ({
      data: {
        issue_id: "issue-1",
        lifecycle_status: "confirmed",
        unconfirmed_change: false,
      },
    }) as ReturnType<typeof useQuery>);
    renderWithI18n(
      <RequirementBadge issue={{ id: "issue-1", kind: "requirement" } as never} showLifecycle />,
    );
    expect(screen.getByText("Confirmed")).toBeInTheDocument();
  });

  it.each([
    { delivery_ready: true, unconfirmed_change: false, label: "Delivery accepted" },
    { delivery_ready: false, unconfirmed_change: false, label: "Confirmed" },
    { delivery_ready: true, unconfirmed_change: true, label: "Change pending" },
  ])("shows $label for the current document and delivery", ({ label, ...lifecycle }) => {
    mockUseQuery.mockImplementation(() => ({
      data: {
        issue_id: "issue-1", lifecycle_status: "confirmed",
        confirmed_revision: 4, accepted_revision: 4, ...lifecycle,
      },
    }) as ReturnType<typeof useQuery>);
    renderWithI18n(
      <RequirementBadge issue={{ id: "issue-1", kind: "requirement" } as never} showLifecycle />,
    );
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it("marks only ordinary tasks without a parent as top-level", () => {
    renderWithI18n(
      <>
        <TopLevelTaskBadge issue={{ id: "root", kind: "task", parent_issue_id: null } as never} />
        <TopLevelTaskBadge issue={{ id: "child", kind: "task", parent_issue_id: "root" } as never} />
        <TopLevelTaskBadge issue={{ id: "requirement", kind: "requirement", parent_issue_id: null } as never} />
        <TopLevelTaskBadge issue={{ id: "legacy", parent_issue_id: null } as never} />
      </>,
    );
    expect(screen.getByText("T")).toBeInTheDocument();
    expect(screen.getAllByText("T")).toHaveLength(1);
  });
});
