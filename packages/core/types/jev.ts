export const DEFAULT_JEV_MODEL = "Mapika/decider-2b";
export const DEFAULT_JEV_REVISION = "7614a6c7ea5a047aa7d7bcfb1a0015469381c3e3";
export const LEGACY_JEV_REVISION = "533964dae8be954c5b5e19fa4948e48408094c1e";

export const JEV_MODEL_PRESETS = [
  { id: DEFAULT_JEV_MODEL, revision: DEFAULT_JEV_REVISION, version: "v12" },
  { id: "Mapika/decider-4b", revision: "585473dec4fa93f0325c2bf02dda7273b61f44c1", version: "v3" },
] as const;

export function jevModelLabel(model: { id: string; revision: string }) {
  const preset = JEV_MODEL_PRESETS.find(item => item.id === model.id && item.revision === model.revision);
  const legacy = model.id === DEFAULT_JEV_MODEL && model.revision === LEGACY_JEV_REVISION;
  return [model.id, legacy ? "v11" : preset?.version, model.revision.slice(0, 8)].filter(Boolean).join(" · ");
}

export type JevSource = "agent_context" | "local" | "remote";
export type JevQuestionType = "choice" | "score" | "noul";

export interface WorkspaceJevConfig {
  source: JevSource;
  model_id?: string;
  model_revision?: string;
  device?: "auto" | "cpu" | "cuda" | "mps";
  endpoint?: string;
  credential_env?: string;
  timeout_seconds: number;
  revision: number;
}

// Switching sources is a local edit. Recover the saved pin when returning
// to it, and never carry a remote endpoint or credential into another source.
export function jevConfigForSource(
  source: JevSource,
  draft: WorkspaceJevConfig,
  saved?: WorkspaceJevConfig | null,
): WorkspaceJevConfig {
  if (draft.source === source) return draft;
  const common = { source, timeout_seconds: draft.timeout_seconds, revision: draft.revision };
  if (source === "local") {
    const pin = saved?.source === source ? saved : undefined;
    return {
      ...common,
      model_id: pin?.model_id ?? DEFAULT_JEV_MODEL,
      model_revision: pin?.model_revision ?? DEFAULT_JEV_REVISION,
      device: pin?.device ?? "auto",
    };
  }
  if (source === "remote" && saved?.source === source) {
    return { ...common, model_id: saved.model_id, endpoint: saved.endpoint, credential_env: saved.credential_env };
  }
  return common;
}

export function sameJevSettings(a: WorkspaceJevConfig, b: WorkspaceJevConfig) {
  return a.source === b.source && a.timeout_seconds === b.timeout_seconds &&
    (a.model_id ?? "") === (b.model_id ?? "") && (a.model_revision ?? "") === (b.model_revision ?? "") &&
    (a.device ?? "auto") === (b.device ?? "auto") && (a.endpoint ?? "") === (b.endpoint ?? "") &&
    (a.credential_env ?? "") === (b.credential_env ?? "");
}

export interface WorkspaceJevConfigResponse {
  workspace_id: string;
  config: WorkspaceJevConfig;
  revision: number;
}

export interface UpdateWorkspaceJevConfigRequest {
  config: WorkspaceJevConfig;
  revision: number;
}

export function validRemoteJev(config: WorkspaceJevConfig) {
  try {
    const url = new URL(config.endpoint ?? "");
    return url.protocol === "https:" && !!url.host && !url.username && !url.password && !url.hash && !url.search &&
      !!config.model_id?.trim() && (!config.credential_env || /^JEV_[A-Z0-9_]{1,80}$/.test(config.credential_env));
  } catch {
    return false;
  }
}
