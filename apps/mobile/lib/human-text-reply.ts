import type { HumanRequest } from "@multica/core/types";
import { matchHumanTextAnswer } from "@multica/core/human-requests/text-answer";

export type HumanTextTarget = { workspaceId: string; channel: "chat" | "comment"; scopeId: string };
export type AnswerSelection = { id: string; revision: number };
export function textRequests(
  rows: HumanRequest[],
  target: HumanTextTarget,
  userId: string,
  now = Date.now(),
) {
  return rows.filter(
    (r) =>
      r.workspace_id === target.workspaceId &&
      r.recipient_id === userId &&
      (target.channel === "chat" ? r.chat_session_id : r.issue_id) === target.scopeId &&
      r.status === "pending" &&
      r.can_respond &&
      r.payload.response_mode === "chat_or_card" &&
      (r.payload.kind === "choice" || r.payload.kind === "input") &&
      Date.parse(r.expires_at) > now,
  );
}

export function resolveTextAnswer(
  rows: HumanRequest[],
  text: string,
  selected: AnswerSelection | null,
  seen: AnswerSelection | null,
) {
  const bound = selected ?? seen;
  const available = rows.filter((r) => !bound || (r.id === bound.id && r.revision === bound.revision));
  if (bound && !available.length) return { kind: "stale" } as const;
  if (!rows.length) return { kind: "ordinary" } as const;
  const matched = available.flatMap((request) => {
    const answer = matchHumanTextAnswer(request, text, !!selected);
    return answer ? [{ request, answer }] : [];
  });
  if (!matched.length) return { kind: "unmatched" } as const;
  if (matched.length > 1) return { kind: "ambiguous" } as const;
  return { kind: "answer", ...matched[0]! } as const;
}
