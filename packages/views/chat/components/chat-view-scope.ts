import { useScrollRestorationAdapter } from "../../platform/scroll-restoration";

/** UI keys can include a desktop tab. Always use the original session id for API calls. */
export function chatViewId(sessionId: string | null | undefined, tabId?: string) {
  return tabId && sessionId ? JSON.stringify([tabId, sessionId]) : (sessionId ?? "");
}

export function chatDraftScope(workspaceId: string, sessionId: string | null, tabId?: string) {
  return JSON.stringify(tabId ? [workspaceId, sessionId, tabId] : [workspaceId, sessionId]);
}

export function useChatTabId() {
  return useScrollRestorationAdapter()?.tabId;
}
