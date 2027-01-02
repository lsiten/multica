import { z } from "zod";
import { MirrorSourceBindingSchema } from "../api/vscreen-schemas";
import type { TaskMessagePayload } from "./events";

const previewFrameSchema = z.object({ png: z.base64().max(700_000), captured_at: z.iso.datetime({ offset: true }) }).optional().catch(undefined);
const previewStepSchema = z.object({
  index: z.number().int().min(1).max(9),
  total: z.number().int().min(2).max(9),
  kind: z.enum(["open", "launch", "click", "fill", "assert_text", "inspect"]),
}).refine((step) => step.index <= step.total).optional().catch(undefined);

export const taskOperationPreviewSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1), kind: z.literal("desktop"), source: MirrorSourceBindingSchema.refine((binding) => binding.source.kind !== "window"),
    chat_session_id: z.uuid().optional().catch(undefined), agent_name: z.string().optional().catch(undefined),
    runtime_name: z.string().optional().catch(undefined) }),
  z.object({
    id: z.string().min(1), kind: z.literal("web"),
    frame: previewFrameSchema,
    step: previewStepSchema,
  }),
  z.object({ id: z.string().min(1), kind: z.literal("device"), frame: previewFrameSchema, waiting_for_device: z.boolean().optional().catch(undefined), step: previewStepSchema }),
  z.object({ id: z.string().min(1), kind: z.literal("sandbox_desktop"), frame: previewFrameSchema }),
]);

export type TaskOperationPreview = z.infer<typeof taskOperationPreviewSchema>;

export async function readTaskPreviewStatus(
  read: () => Promise<TaskOperationPreview | null>,
  preview: TaskOperationPreview | null | undefined,
  statusFor: (error: unknown) => number | undefined,
) {
  try {
    return await read();
  } catch (error) {
    const status = statusFor(error);
    const interrupted = error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError") ||
      status === 0 || status === 408 || status === 429 ||
      (status !== undefined && status >= 500 && status <= 599 && status !== 501);
    // An admitted desktop viewer has its own bounded media grant and liveness checks.
    if (interrupted && preview?.kind === "desktop") return preview;
    if (status !== undefined && !interrupted) return null;
    throw error;
  }
}

export function desktopPreviewStep(messages: readonly TaskMessagePayload[] | undefined) {
  const latest = messages?.findLast((message) => message.type === "tool_use" || message.type === "tool_result");
  if (latest?.type !== "tool_use" || latest.details_hidden || !latest.tool) return null;
  const tool = latest.tool.toLowerCase().replaceAll("-", "_");
  const desktopTool = /(^|[_:.])agent_desktop([_:.]|$)/.test(tool)
    || /(^|[_:.])multica_device[_:.]+desktop[_:.]/.test(tool);
  if (!desktopTool) return null;
  if (/(?:^|[_:.])(click|tap|press)$/.test(tool)) return "clicking";
  if (/(?:^|[_:.])(type|fill|set_value)$/.test(tool)) return "typing";
  if (/(?:^|[_:.])(snapshot|screenshot|find|observe)$/.test(tool)) return "inspecting";
  if (/(?:^|[_:.])(scroll|scroll_to)$/.test(tool)) return "scrolling";
  return "desktop";
}
