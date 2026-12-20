/**
 * Mobile auth store — Zustand. Logic mirrors packages/core/auth/store.ts:
 *   - Token written ONLY on successful verifyCode
 *   - 401 → clear token; non-401 (5xx / network blip) → preserve token so
 *     the next launch can retry
 *   - logout = clear token + clear in-memory user + setToken(null)
 *
 * NOT shared with web/desktop.
 * Storage backend is expo-secure-store (mobile only); web uses HttpOnly
 * cookies, desktop uses localStorage via StorageAdapter.
 */
import { create } from "zustand";
import type { User } from "@multica/core/types";
import { api, ApiError } from "./api";
import { clearToken, getToken, setToken } from "./secure-storage";
import { currentSessionEpoch, invalidateSessionEpoch, sessionEpochChanged } from "./session-epoch";
import { useWorkspaceStore } from "./workspace-store";

interface AuthState {
  user: User | null;
  isLoading: boolean;
  storageError: "read" | "clear" | null;
  initialize: () => Promise<void>;
  sendCode: (email: string) => Promise<void>;
  verifyCode: (email: string, code: string) => Promise<User>;
  logout: () => Promise<void>;
  /** Overwrite the in-memory user — call after PATCH /api/me so name/avatar
   *  edits land without a refetch. Server response is the source of truth. */
  setUser: (user: User) => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isLoading: true,
  storageError: null,

  initialize: async () => {
    const epoch = currentSessionEpoch();
    set({ isLoading: true, storageError: null });
    let token: string | null;
    try {
      await useWorkspaceStore.getState().restoreSlug();
      token = await getToken();
    } catch {
      if (!sessionEpochChanged(epoch)) {
        set({ user: null, isLoading: false, storageError: "read" });
      }
      return;
    }
    if (sessionEpochChanged(epoch)) return;
    api.setToken(token);
    if (!token) {
      set({ user: null, isLoading: false });
      return;
    }
    try {
      const user = await api.getMe();
      if (!sessionEpochChanged(epoch)) set({ user, isLoading: false });
    } catch (err) {
      // The root 401 handler may already have started signing out.
      if (sessionEpochChanged(epoch)) return;
      if (err instanceof ApiError && err.status === 401) {
        await get().logout();
        return;
      }
      set({ user: null, isLoading: false });
    }
  },

  sendCode: async (email) => {
    await api.sendCode(email);
  },

  verifyCode: async (email, code) => {
    const { token, user } = await api.verifyCode(email, code);
    // Signing in replaces the credential just as decisively as signing out:
    // a renewal still in flight for the previous account must not write its
    // result over this one.
    invalidateSessionEpoch();
    const epoch = currentSessionEpoch();
    await setToken(token);
    if (!sessionEpochChanged(epoch)) {
      api.setToken(token);
      set({ user, storageError: null, isLoading: false });
    }
    return user;
  },

  logout: async () => {
    // First statement in the function, before any await. The Keychain delete
    // below is async, so until it lands a concurrent read still returns the
    // token being removed — the epoch is what makes this instant.
    invalidateSessionEpoch();
    const epoch = currentSessionEpoch();
    api.setToken(null);
    set({ user: null, isLoading: true });
    const results = await Promise.allSettled([clearToken(), useWorkspaceStore.getState().clear()]);
    if (!sessionEpochChanged(epoch)) {
      // A failed deletion must retry deletion, never restore the old session.
      const failed = results.some((result) => result.status === "rejected");
      set({ isLoading: false, storageError: failed ? "clear" : null });
    }
  },

  setUser: (user) => set({ user }),
}));
