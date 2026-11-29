import { z } from "zod";
import { parseWithFallback } from "../api/schema";

const summarySchema = z.object({
  id: z.uuid(),
  status: z.enum(["passed", "failed", "error", "unknown"]).catch("unknown"),
  created_at: z.iso.datetime({ offset: true }),
  device_id: z.uuid().nullish().catch(null),
  error: z.string().optional().catch(undefined),
});

const reportSchema = z.object({
  id: z.uuid(),
  result: z.object({
    report: z.unknown().optional(),
    output: z.string().optional().catch(undefined),
    screenshot: z.base64().nullish().catch(null),
    steps: z.array(z.object({
      kind: z.enum(["open", "launch", "click", "fill", "assert_text"]),
      status: z.enum(["passed", "failed", "skipped"]),
      duration_ms: z.number().int().nonnegative(),
      target: z.string().max(512).optional().catch(undefined),
    })).max(9).optional().catch(undefined),
  }),
});

export function parseE2EReportSummaries(raw: unknown) {
  const result = parseWithFallback<z.infer<typeof summarySchema>[] | null>(raw, z.array(summarySchema), null, { endpoint: "test report summaries", redactPayload: true });
  if (result === null) throw new Error("Invalid test report summaries");
  return result;
}

export function parseE2EReport(raw: unknown) {
  const result = parseWithFallback<z.infer<typeof reportSchema> | null>(raw, reportSchema, null, { endpoint: "test report", redactPayload: true });
  if (result === null) throw new Error("Invalid test report");
  return result;
}
