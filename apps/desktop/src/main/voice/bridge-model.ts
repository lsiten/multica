import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { findVoiceModel } from "./catalog";
import type { ModelStore } from "./model-store";

/** Sharing is independent of selecting a model for the local composer. */
export class BridgeModel {
  private selected: string | null = null;
  private readonly path: string;

  constructor(
    directory: string,
    private readonly models: Pick<ModelStore, "isReady">,
  ) {
    this.path = join(directory, "voice-runtime-model");
  }

  get id() {
    return this.selected && this.models.isReady(this.selected) ? this.selected : null;
  }

  async init() {
    const saved = await readFile(this.path, "utf8").catch(() => "");
    this.selected = findVoiceModel(saved) && this.models.isReady(saved) ? saved : null;
  }

  async select(value: unknown) {
    if (value === null) {
      await rm(this.path, { force: true });
      this.selected = null;
      return;
    }
    if (typeof value !== "string" || !findVoiceModel(value) || !this.models.isReady(value)) {
      throw new Error("Select an installed speech model");
    }
    const temp = this.path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, value, { mode: 0o600 });
      await rename(temp, this.path);
      this.selected = value;
    } finally {
      await rm(temp, { force: true });
    }
  }
}

export function speechLanguage(raw?: string) {
  if (!raw || raw === "auto") return "auto";
  if (raw === "zh-Hans" || raw === "zh-Hant") return "zh";
  if (raw === "pt-BR") return "pt";
  return raw;
}
