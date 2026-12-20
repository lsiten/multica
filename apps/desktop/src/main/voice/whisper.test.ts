// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { Tensor, type LogitsProcessorList } from "@huggingface/transformers";

const transcriber = vi.hoisted(() =>
  vi.fn(
    async (_samples: Float32Array, options: { language: string; logits_processor: LogitsProcessorList }) => {
      options.logits_processor._call([], new Tensor("float32", new Float32Array([10, 0]), [1, 2]));
      return { text: "中文" };
    },
  ),
);
vi.mock("@huggingface/transformers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@huggingface/transformers")>()),
  env: {},
  pipeline: async () => transcriber,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each([
  {
    name: "audible audio",
    samples: Float32Array.from({ length: 16000 }, (_, i) => 0.1 * Math.sin(i / 10)),
    accepted: true,
  },
  { name: "silence", samples: new Float32Array(16000), accepted: false },
  {
    name: "captured Opus silence residue",
    samples: new Float32Array(16000).fill(2.0345869483764863e-34),
    accepted: false,
  },
  { name: "DC offset", samples: new Float32Array(16000).fill(0.1), accepted: false },
  {
    name: "isolated click",
    samples: Float32Array.from({ length: 16000 }, (_, i) => (i === 100 ? 0.8 : 0)),
    accepted: false,
  },
])("transcribes $name only when audio contains a signal", async ({ samples, accepted }) => {
  const { loadWhisper } = await import("./whisper");
  const decode = await loadWhisper("/unused-voice-test");
  if (accepted) {
    await expect(decode(samples, "zh")).resolves.toBe("中文");
    expect(transcriber.mock.calls[0]?.[1].language).toBe("zh");
  } else {
    await expect(decode(samples, "auto")).rejects.toThrow("no_speech");
    expect(transcriber).not.toHaveBeenCalled();
  }
});
