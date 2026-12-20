export const DEFAULT_JEV_MODEL = "Mapika/decider-2b";
export const DEFAULT_JEV_REVISION = "533964dae8be954c5b5e19fa4948e48408094c1e";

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
