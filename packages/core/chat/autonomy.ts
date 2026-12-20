import type { ChatAutonomyPolicyOverride } from "../types/chat-autonomy";

export function chatPolicyFromDraft(draft: {
  duration: string;
  tokens: string;
  cost: string;
}): ChatAutonomyPolicyOverride | null {
  const values = [draft.duration, draft.tokens, draft.cost];
  if (values.some((value) => !/^\d*$/.test(value.trim()) || !Number.isSafeInteger(Number(value)))) return null;
  const duration = Number(draft.duration);
  if (duration > 86400) return null;
  return {
    mode: "autonomous",
    max_duration_seconds: duration,
    max_token_count: Number(draft.tokens),
    max_cost_usd_ticks: Number(draft.cost),
  };
}
