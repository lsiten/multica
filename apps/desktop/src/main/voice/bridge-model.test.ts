// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BridgeModel, speechLanguage } from "./bridge-model";
import { WHISPER_MODEL_ID } from "./catalog";

it("shares only an explicitly selected installed model and restores or revokes it on restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "voice-bridge-model-"));
  try {
    const ready = new Set<string>();
    const options = { isReady: (id: string) => ready.has(id) };
    const selection = new BridgeModel(root, options);
    await selection.init();
    expect(selection.id).toBeNull();
    await expect(selection.select(WHISPER_MODEL_ID)).rejects.toThrow();
    ready.add(WHISPER_MODEL_ID);
    await expect(selection.select("../other")).rejects.toThrow();
    expect(selection.id).toBeNull();
    await selection.select(WHISPER_MODEL_ID);
    const restored = new BridgeModel(root, options);
    await restored.init();
    expect(restored.id).toBe(WHISPER_MODEL_ID);
    ready.clear();
    expect(restored.id).toBeNull();
    await restored.select(null);
    ready.add(WHISPER_MODEL_ID);
    await selection.init();
    expect(selection.id).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps automatic detection separate from a language hint", () => {
  expect(speechLanguage()).toBe("auto");
  expect(speechLanguage("zh-Hant")).toBe("zh");
  expect(speechLanguage("pt-BR")).toBe("pt");
  expect(speechLanguage("yue")).toBe("yue");
});
