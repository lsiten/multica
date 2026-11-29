// @vitest-environment node
import { Children, isValidElement } from "react";
import { expect, it, vi } from "vitest";
import { ProjectHandoffProgress } from "./project-handoff-progress";

vi.mock("react-native", () => ({ View: "View" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/lib/i18n", () => ({
  useLocale: () => "en",
  useT: () => ({
    t: (key: string, numbers?: { received: string; total: string }) => {
      if (key === "handoff.progress_bytes" && numbers) return `${numbers.received} / ${numbers.total} B`;
      return key;
    },
  }),
}));

it.each([
  { received: 1024, percent: 50, label: "Receiving file", bytes: "1,024 / 2,048 B" },
  { received: 2048, percent: 100, label: "handoff.awaiting_confirmation", bytes: "2,048 / 2,048 B" },
])("shows byte progress at $percent% while awaiting the terminal receipt", ({ received, percent, label, bytes }) => {
  const rendered = ProjectHandoffProgress({
    progress: { received_bytes: received, total_bytes: 2048 }, receivingLabel: "Receiving file",
  });
  const [status, bar, count] = Children.toArray(rendered.props.children);
  if (!isValidElement(status) || !isValidElement(bar) || !isValidElement(count)) {
    throw new TypeError("Expected a status, accessible progress bar and byte count");
  }
  expect(status.props).toMatchObject({ children: label, accessibilityLiveRegion: "polite" });
  expect(bar.props).toMatchObject({
    accessibilityRole: "progressbar",
    accessibilityValue: { min: 0, max: 100, now: percent, text: bytes },
  });
  expect(count.props).toMatchObject({ children: bytes });
});
