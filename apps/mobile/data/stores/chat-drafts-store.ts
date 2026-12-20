/**
 * Per-session chat drafts. In-memory only — drafts survive tab switches and
 * navigation, but are lost on app cold start. v1 doesn't persist (an
 * SecureStore-backed write on every keystroke would be wasteful; if user
 * feedback shows people lose work to backgrounding kills, persist via the
 * usual debounced flush pattern in v2).
 *
 * Key conventions:
 *   - Real session id (UUID) for any existing session
 *   - DRAFT_NEW_SESSION sentinel for the not-yet-created new-chat input
 */
import type { Attachment } from "@multica/core/types";
import { create } from "zustand";
import { subscribeSessionEpoch } from "@/data/session-epoch";

export const DRAFT_NEW_SESSION = "__new__";

interface ChatDraftsState {
  drafts: Record<string, string>;
  setDraft: (sessionId: string, text: string) => void;
  clearDraft: (sessionId: string) => void;
  /** Move the `__new__` draft onto a freshly-created session id without
   *  the user seeing an empty input on the first frame after send. */
  promoteNewDraft: (newSessionId: string, sourceKey?: string) => void;
}

export const useChatDraftsStore = create<ChatDraftsState>((set, get) => ({
  drafts: {},
  setDraft: (sessionId, text) => {
    const current = get().drafts;
    // Skip the set when the value is identical — Zustand would still emit
    // a notification and trigger a re-render of every selector subscriber.
    if (current[sessionId] === text) return;
    if (text === "") {
      // Empty input == no draft; prune so we don't accumulate dead keys.
      if (!(sessionId in current)) return;
      const next = { ...current };
      delete next[sessionId];
      set({ drafts: next });
      return;
    }
    set({ drafts: { ...current, [sessionId]: text } });
  },
  clearDraft: (sessionId) => {
    const current = get().drafts;
    if (!(sessionId in current)) return;
    const next = { ...current };
    delete next[sessionId];
    set({ drafts: next });
  },
  promoteNewDraft: (newSessionId, sourceKey = DRAFT_NEW_SESSION) => {
    const current = get().drafts;
    const pending = current[sourceKey];
    if (!pending) return;
    const next = { ...current, [newSessionId]: pending };
    delete next[sourceKey];
    set({ drafts: next });
  },
}));

subscribeSessionEpoch(() => useChatDraftsStore.setState({ drafts: {} }));

export type ChatRestore = {
  id: string;
  sessionId: string;
  content: string;
  attachments?: Attachment[];
  serverId?: string;
};
interface Restores {
  pending: Record<string, ChatRestore[]>;
  staged: Record<string, Attachment[]>;
  applied: Record<string, true>;
  enqueue: (item: ChatRestore) => void;
  accept: (item: ChatRestore, content?: string) => boolean;
  removeFile: (sessionId: string, id?: string) => void;
  consumed: (id: string) => void;
}
export const useChatRestores = create<Restores>((set, get) => ({
  pending: {},
  staged: {},
  applied: {},
  enqueue(item) {
    const current = get().pending[item.sessionId] ?? [];
    if (
      current.some((restore) => restore.id === item.id) ||
      (item.serverId && get().applied[item.serverId])
    )
      return;
    set((s) => ({ pending: { ...s.pending, [item.sessionId]: [...current, item] } }));
  },
  accept(item, content = item.content) {
    const state = get();
    const drafts = useChatDraftsStore.getState();
    if (
      drafts.drafts[item.sessionId] ||
      state.staged[item.sessionId]?.length ||
      state.pending[item.sessionId]?.[0] !== item
    )
      return false;
    if (content) drafts.setDraft(item.sessionId, content);
    set({
      pending: { ...state.pending, [item.sessionId]: state.pending[item.sessionId]!.slice(1) },
      staged: { ...state.staged, [item.sessionId]: item.attachments ?? [] },
      applied: item.serverId ? { ...state.applied, [item.serverId]: true } : state.applied,
    });
    return true;
  },
  removeFile(sessionId, id) {
    if (!get().staged[sessionId]?.length) return;
    set((s) => ({
      staged: {
        ...s.staged,
        [sessionId]: id ? (s.staged[sessionId] ?? []).filter((a) => a.id !== id) : [],
      },
    }));
  },
  consumed(id) {
    const applied = { ...get().applied };
    delete applied[id];
    set({ applied });
  },
}));
subscribeSessionEpoch(() => useChatRestores.setState({ pending: {}, staged: {}, applied: {} }));
