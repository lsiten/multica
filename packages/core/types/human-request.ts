export interface HumanRequestChoice {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface HumanRequestPayload {
  key: string;
  kind: "confirmation" | "choice" | "input" | "manual" | "unknown";
  title: string;
  steps: string[];
  action_label: string;
  next: string;
  impact?: string;
  choices: HumanRequestChoice[];
  input_label?: string;
  verification?: string;
  details?: string;
  /** Direct sub-issues selected by a requirement change-review card. */
  affected_issue_ids?: string[];
  affected_scope?: "none" | "selected" | "all";
  acceptance_checks?: Array<{ label: string; evidence: string; issue_ids: string[]; needs_recheck?: boolean }>;
  requirement_plan?: Array<{
    key: string; title: string; deliverable: string; acceptance: string;
    owner: "agent" | "member" | "unassigned";
    depends_on: string[]; existing_issue_id?: string;
  }>;
  requirement_review?: {
    revision: number;
    base_revision?: number;
    targets?: Array<{ id: string; number: number; title: string; status: string; run_id?: string; attachments?: number }>;
  };
  response_mode?: "card_only" | "chat_or_card";
  purpose?: "desktop_approval";
}

export interface HumanRequestAnswer {
  revision: number;
  decision: "approve" | "reject" | "choice" | "input" | "completed";
  answer?: string;
  created_issue_ids?: string[];
}

export interface HumanRequest {
  id: string;
  workspace_id: string;
  source_task_id: string;
  agent_id: string;
  recipient_id: string;
  issue_id: string | null;
  chat_session_id: string | null;
  project_id: string | null;
  revision: number;
  status: "pending" | "answered" | "declined" | "cancelled" | "expired" | "unknown";
  payload: HumanRequestPayload;
  response: HumanRequestAnswer | null;
  response_task_id: string | null;
  can_respond: boolean;
  expires_at: string;
}

export interface HumanTextReplyResult {
  request: HumanRequest;
  reply: { channel: string; text: string; reply_id?: string; created_at?: string } | null;
  task_id: string | null;
}

export interface HumanResponseReceipt { request_id: string; revision: number; label: string }
