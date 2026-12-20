// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ChatSessionProject } from "@multica/core/types";
import { I18nProvider } from "@multica/core/i18n/react";
import enChat from "../../locales/en/chat.json";
import { ChatProjectSelector } from "./chat-project-selector";

it("shows unavailable projects as disabled choices", async () => {
  const projects: ChatSessionProject[] = [
    { id: "associated", workspace_id: "ws", title: "Associated", role: "associated", selectable: true },
    { id: "unavailable", workspace_id: "ws", title: "Unavailable", role: "unavailable", selectable: false },
  ];
  render(
    <I18nProvider locale="en" resources={{ en: { chat: enChat } }}>
      <ChatProjectSelector projects={projects} selectedProjectId="associated" selectionRequired={false} onSelect={vi.fn()} />
    </I18nProvider>,
  );
  fireEvent.click(screen.getByRole("combobox"));
  expect(await screen.findByRole("option", { name: "Unavailable" })).toHaveAttribute("aria-disabled", "true");
});

it("names the unchanged execution project and offers a separate chat in the browsed project", () => {
  const onStartChat = vi.fn();
  const onSelect = vi.fn();
  render(
    <I18nProvider locale="en" resources={{ en: { chat: enChat } }}>
      <ChatProjectSelector projects={[{ id: "b", workspace_id: "ws", title: "Beta", role: "available" }]}
        selectedProjectId="b" selectionRequired={false} onSelect={onSelect}
        executionProject="Alpha" showDestination onStartChat={onStartChat} />
    </I18nProvider>,
  );
  expect(screen.getByText("Sending to Alpha")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "New chat in Beta" }));
  expect(onStartChat).toHaveBeenCalledOnce();
  expect(onSelect).not.toHaveBeenCalled();
});
