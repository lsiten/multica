import { app, BrowserWindow, ipcMain, net, utilityProcess } from "electron";
import { join } from "path";
import {
  MAX_VOICE_SAMPLES,
  VOICE_HISTORY_AUDIO_CHANNEL,
  VOICE_HISTORY_CHANGED_CHANNEL,
  VOICE_HISTORY_CLEAR_CHANNEL,
  VOICE_HISTORY_LIST_CHANNEL,
  VOICE_HISTORY_REMOVE_CHANNEL,
  VOICE_HISTORY_RETENTION_CHANNEL,
  VOICE_HISTORY_SAVE_CHANNEL,
  VOICE_HISTORY_UPDATE_CHANNEL,
  VOICE_MODEL_CANCEL_CHANNEL,
  VOICE_MODEL_DELETE_CHANNEL,
  VOICE_MODEL_DOWNLOAD_CHANNEL,
  VOICE_MODELS_CHANGED_CHANNEL,
  VOICE_MODELS_LIST_CHANNEL,
  VOICE_PREPARE_CHANNEL,
  VOICE_SAMPLE_RATE,
  VOICE_RUNTIME_MODEL_CHANNEL,
  VOICE_TRANSCRIBE_CHANNEL,
  type VoiceHistoryAudio,
  type VoiceHistoryEntry,
  type VoiceHistoryStatus,
  type VoiceModelsSnapshot,
  type VoiceTranscribeResult,
} from "../../shared/voice";
import { VOICE_REVISION } from "../voice-assets";
import { startVoiceBridge } from "../voice-bridge";
import { decodeVoiceAudio } from "../voice-decoder";
import { VoiceTranscriptionError } from "../voice-error";
import { findVoiceModel, VOICE_MODELS, WHISPER_MODEL_ID } from "./catalog";
import { BridgeModel, speechLanguage } from "./bridge-model";
import { VoiceEngine } from "./engine";
import { MAX_HISTORY_AUDIO_BYTES, VoiceHistoryStore } from "./history-store";
import { ModelStore } from "./model-store";
import { hotwordList, type LoadSpec } from "./worker-protocol";
import workerPath from "./worker?modulePath";

const HISTORY_STATUSES = new Set<VoiceHistoryStatus>(["transcribing", "done", "failed", "interrupted"]);

function keepDaysOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function broadcast(channel: string, payload?: unknown) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

/** Matches VOICE_LANGUAGES in @multica/core/voice. */
const LANGUAGES = new Set(["auto", "zh", "en", "ja", "ko", "yue", "pt", "es", "fr", "ru"]);

/**
 * `asarUnpack: resources/**` puts the engine's native files next to the
 * archive; in dev the path has no `app.asar` and the replace is a no-op.
 */
function engineDir(): string {
  return join(app.getAppPath(), "resources", "voice-engine").replace("app.asar", "app.asar.unpacked");
}

export async function setupVoiceInput(): Promise<void> {
  const engine = new VoiceEngine({
    engineDir: engineDir(),
    fork: (args) => utilityProcess.fork(workerPath, args, { serviceName: "Multica Voice" }),
  });
  const userData = app.getPath("userData");
  const catalog = VOICE_MODELS.filter((model) => model.recognizer === "whisper" || engine.available());
  const snapshot = (): VoiceModelsSnapshot => ({
    engineAvailable: catalog.length > 0,
    models: store.list(),
    runtimeModelId: shared.id,
  });
  const store: ModelStore = new ModelStore({
    root: join(userData, "voice-models"),
    catalog,
    legacyFolders: { [WHISPER_MODEL_ID]: join(userData, "voice", VOICE_REVISION) },
    fetch: (url, init) => net.fetch(url, init),
    onChange: () => broadcast(VOICE_MODELS_CHANGED_CHANNEL, snapshot()),
  });
  const shared = new BridgeModel(userData, store);
  const ready = store.init().then(() => shared.init());
  let verified: string | null = null;
  let sharing: AbortController | undefined;
  const history = new VoiceHistoryStore({
    root: join(app.getPath("userData"), "voice-history"),
    onChange: () => broadcast(VOICE_HISTORY_CHANGED_CHANNEL),
  });
  const historyReady = history.init().catch(() => {});

  const loadSpec = (request: unknown): LoadSpec | null => {
    if (!request || typeof request !== "object") return null;
    const { modelId, language, hotwords } = request as { modelId?: unknown; language?: unknown; hotwords?: unknown };
    const model = typeof modelId === "string" ? findVoiceModel(modelId) : undefined;
    if (!model || !catalog.includes(model)) return null;
    if (language !== undefined && (typeof language !== "string" || !LANGUAGES.has(language))) return null;
    if (typeof language === "string" && language !== "auto" && !model.languages.includes(language)) return null;
    const hint = model.languageHint && typeof language === "string" ? language : "auto";
    const words = model.hotwords ? hotwordList(hotwords) : "";
    return {
      key: `${model.id}@${model.revision}:${hint}:${words}`,
      recognizer: model.recognizer,
      dir: store.modelDir(model.id),
      language: hint,
      hotwords: words,
    };
  };
  const modelIdOf = (request: unknown) => (request as { modelId: string }).modelId;

  const changeSharing = async (value: unknown) => {
    await shared.select(value);
    verified = null;
    sharing?.abort();
    broadcast(VOICE_MODELS_CHANGED_CHANNEL, snapshot());
  };
  ipcMain.handle(VOICE_RUNTIME_MODEL_CHANNEL, async (event, value: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Untrusted voice settings sender");
    }
    await ready;
    await changeSharing(value);
  });
  ipcMain.handle(VOICE_MODELS_LIST_CHANNEL, async () => {
    await ready;
    return snapshot();
  });
  ipcMain.handle(VOICE_MODEL_DOWNLOAD_CHANNEL, async (_event, id: unknown) => {
    await ready;
    if (typeof id === "string") void store.download(id);
  });
  ipcMain.handle(VOICE_MODEL_CANCEL_CHANNEL, (_event, id: unknown) => {
    if (typeof id === "string") store.cancel(id);
  });
  ipcMain.handle(VOICE_MODEL_DELETE_CHANNEL, async (_event, id: unknown) => {
    if (typeof id !== "string" || !findVoiceModel(id)) return;
    await ready;
    if (shared.id === id) await changeSharing(null);
    engine.stop();
    await store.remove(id);
  });
  ipcMain.on(VOICE_PREPARE_CHANNEL, (_event, request: unknown) => {
    void ready.then(() => {
      const spec = loadSpec(request);
      if (spec && store.isReady(modelIdOf(request))) engine.prepare(spec);
    });
  });
  ipcMain.handle(VOICE_TRANSCRIBE_CHANNEL, async (_event, request: unknown): Promise<VoiceTranscribeResult> => {
    await ready;
    const spec = loadSpec(request);
    const samples = (request as { samples?: unknown } | null)?.samples;
    if (!spec || !(samples instanceof Float32Array) || samples.length === 0 || samples.length > MAX_VOICE_SAMPLES || !samples.every(Number.isFinite)) {
      return { ok: false, reason: "failed", error: "invalid request" };
    }
    if (!store.isReady(modelIdOf(request))) return { ok: false, reason: "model-missing" };
    try {
      return { ok: true, text: await engine.transcribe(spec, samples, VOICE_SAMPLE_RATE) };
    } catch (err) {
      return { ok: false, reason: "failed", error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(VOICE_HISTORY_LIST_CHANNEL, async (): Promise<VoiceHistoryEntry[]> => {
    await historyReady;
    await history.expire();
    return history.list();
  });
  ipcMain.handle(VOICE_HISTORY_SAVE_CHANNEL, async (_event, request: unknown): Promise<VoiceHistoryEntry | null> => {
    await historyReady;
    const { audio, mimeType, durationMs, keepDays } = (request ?? {}) as Record<string, unknown>;
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0 || audio.byteLength > MAX_HISTORY_AUDIO_BYTES) return null;
    if (typeof mimeType !== "string" || typeof durationMs !== "number" || !Number.isFinite(durationMs)) return null;
    return history.save(audio, mimeType.slice(0, 100), Math.max(0, durationMs), keepDaysOf(keepDays));
  });
  ipcMain.handle(VOICE_HISTORY_UPDATE_CHANNEL, async (_event, id: unknown, patch: unknown) => {
    await historyReady;
    const { status, text } = (patch ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !HISTORY_STATUSES.has(status as VoiceHistoryStatus)) return;
    await history.update(id, { status: status as VoiceHistoryStatus, text: typeof text === "string" ? text : undefined });
  });
  ipcMain.handle(VOICE_HISTORY_AUDIO_CHANNEL, async (_event, id: unknown): Promise<VoiceHistoryAudio | null> => {
    await historyReady;
    return typeof id === "string" ? history.audio(id) : null;
  });
  ipcMain.handle(VOICE_HISTORY_REMOVE_CHANNEL, async (_event, id: unknown) => {
    await historyReady;
    if (typeof id === "string") await history.remove(id);
  });
  ipcMain.handle(VOICE_HISTORY_RETENTION_CHANNEL, async (_event, keepDays: unknown) => {
    await historyReady;
    if (keepDays === null || typeof keepDays === "number") await history.setRetention(keepDaysOf(keepDays));
  });
  ipcMain.handle(VOICE_HISTORY_CLEAR_CHANNEL, async () => {
    await historyReady;
    await history.clear();
  });

  const descriptorPath = join(userData, "voice-bridge.json");
  let stopBridge: (() => void) | undefined;
  try {
    stopBridge = await startVoiceBridge(descriptorPath, async (audio, signal) => {
      await ready;
      const modelId = shared.id;
      const spec = loadSpec({ modelId, language: speechLanguage(audio.language) });
      if (!modelId || !spec) throw new Error("No compatible runtime voice model");
      sharing = new AbortController();
      const lifetime = AbortSignal.any([signal, sharing.signal]);
      try {
        const samples = await decodeVoiceAudio(audio, lifetime);
        lifetime.throwIfAborted();
        const text = await engine.transcribe(spec, samples, VOICE_SAMPLE_RATE, lifetime);
        lifetime.throwIfAborted();
        verified = modelId;
        return text;
      } catch (error) {
        if (error instanceof Error && (error.message === "no_speech" || error.message === "unreliable_transcript")) {
          throw new VoiceTranscriptionError(error.message);
        }
        verified = null;
        throw error;
      } finally {
        sharing = undefined;
      }
    }, () => {
      const model = shared.id && findVoiceModel(shared.id);
      return model
        ? { phase: model.id === verified ? "ready" : "configured", languages: model.languages }
        : { phase: "unconfigured" };
    });
    process.env.MULTICA_DESKTOP_VOICE_DESCRIPTOR = descriptorPath;
  } catch (error) {
    console.warn("Desktop voice bridge unavailable", error);
  }
  app.on("will-quit", () => {
    stopBridge?.();
    engine.stop();
  });
}
