// @vitest-environment node
import { expect, it } from "vitest";
import { speechEdit } from "./voice-insert";

const insertSpeech = (...args: Parameters<typeof speechEdit>) => speechEdit(...args)?.text ?? args[0];

const prefs = { removeFillers: true, vocabulary: ["GitHub"] };

it("keeps punctuation and replaces only the selected words", () => {
  expect(speechEdit("Open it.", { start: 5, end: 7 }, "git hub", prefs)).toEqual({
    text: "Open GitHub.",
    caret: 11,
  });
  expect(insertSpeech("Open it.", { start: 5, end: 7 }, "um, git hub", prefs)).toBe("Open GitHub.");
  expect(insertSpeech("打开旧版，继续", { start: 2, end: 4 }, "嗯，新版", prefs)).toBe("打开新版，继续");
  expect(insertSpeech("Text", { start: 1, end: 3 }, "um", prefs)).toBe("Text");
});

it("handles an outdated selection and punctuation next to the new text", () => {
  expect(insertSpeech("(now)", { start: 1, end: 4 }, "ready", prefs)).toBe("(ready)");
  expect(insertSpeech("Go", { start: 40, end: 40 }, "home", prefs)).toBe("Go home");
  expect(insertSpeech("Hello", undefined, ".", prefs)).toBe("Hello.");
});
