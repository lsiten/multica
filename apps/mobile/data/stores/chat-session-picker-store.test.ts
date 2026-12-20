// @vitest-environment node
import { expect, it } from "vitest";
import { useChatSessionPickerStore } from "./chat-session-picker-store";

it("does not consume the new selection from a previous chat screen or workspace", () => {
  const { requestSelect, consumeSelect, reset } = useChatSessionPickerStore.getState();
  requestSelect("old");
  const first = useChatSessionPickerStore.getState().selectRequest!;
  reset();
  requestSelect(null, "new-agent");
  const current = useChatSessionPickerStore.getState().selectRequest!;
  consumeSelect(first);
  expect(useChatSessionPickerStore.getState().selectRequest).toBe(current);
  consumeSelect(current);
  expect(useChatSessionPickerStore.getState().selectRequest).toBeNull();
  reset();
});
