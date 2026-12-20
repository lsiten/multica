"use client";

import { useSyncExternalStore } from "react";
import { defaultStorage } from "@multica/core/platform";

const listeners = new Set<() => void>();

function subscribe(notify: () => void) {
  listeners.add(notify);
  window.addEventListener("storage", notify);
  return () => {
    listeners.delete(notify);
    window.removeEventListener("storage", notify);
  };
}

// Retain the original key so the chat recorder and meeting list use the same
// saved destination, including across tabs in the same desktop window.
export function useMeetingRuntime(accountId: string, workspaceId: string) {
  const key = "meeting-default-runtime:" + JSON.stringify([accountId, workspaceId]);
  const runtime = useSyncExternalStore(
    subscribe,
    () => defaultStorage.getItem(key) ?? "",
    () => "",
  );
  const select = (value: string) => {
    if (!accountId || !workspaceId) return;
    if (value) defaultStorage.setItem(key, value);
    else defaultStorage.removeItem(key);
    for (const notify of listeners) notify();
  };
  return [runtime, select] as const;
}
