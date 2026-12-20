import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { defaultStorage } from "../platform/storage";

/** The directory currently selected by the desktop file surface. */
export interface CurrentLocalDirectory {
  path: string;
  taskId?: string;
  projectResourceId?: string;
  runtimeId: string;
  workspaceId: string;
  label?: string;
}

interface LocalDirectoryState {
  byScope: Record<string, CurrentLocalDirectory>;
  setCurrentDirectory: (scope: string, directory: CurrentLocalDirectory) => void;
  clearCurrentDirectory: (scope: string) => void;
}

export function directoryScopeKey(
  wsId: string,
  accountId: string | undefined,
  sessionId: string | null | undefined,
  projectId: string,
  tabId?: string,
) {
  const parts = [wsId, accountId, sessionId, projectId];
  if (tabId) parts.push(tabId);
  return JSON.stringify(parts);
}

/** Selection is only a hint. Reads always resolve against this chat's live directory list. */
export const useLocalDirectoryStore = create<LocalDirectoryState>()(
  persist(
    (set) => ({
      byScope: {},
      setCurrentDirectory: (scope, directory) =>
        set((state) => ({ byScope: { ...state.byScope, [scope]: directory } })),
      clearCurrentDirectory: (scope) =>
        set((state) => {
          if (!state.byScope[scope]) return state;
          const byScope = { ...state.byScope };
          delete byScope[scope];
          return { byScope };
        }),
    }),
    {
      name: "multica_local_directory",
      storage: createJSONStorage(() => defaultStorage),
      partialize: (state) => ({ byScope: state.byScope }),
      // A legacy workspace-only entry has no owner, session or project to bind to.
      version: 2,
      migrate: () => ({ byScope: {} }),
    },
  ),
);

export function selectCurrentLocalDirectory(scope: string) {
  return (state: LocalDirectoryState) => state.byScope[scope] ?? null;
}

// Desktop mounts one tab at a time. Keep the last confirmed browser choice
// while its panel is unmounted, without persisting server data or changing
// the session's execution project.
interface TabProjectState {
  choices: Record<string, string | null>;
  remember: (key: string, projectId: string | null) => void;
}
export const useChatTabProject = create<TabProjectState>((set) => ({
  choices: {},
  remember: (key, projectId) =>
    set((state) => {
      if (state.choices[key] === projectId) return state;
      const choices = { ...state.choices };
      delete choices[key];
      const oldest = Object.keys(choices);
      if (oldest.length >= 256) delete choices[oldest[0]!];
      choices[key] = projectId;
      return { choices };
    }),
}));
