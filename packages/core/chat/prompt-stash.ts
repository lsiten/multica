"use client";

import { useEffect, useMemo } from "react";
import { createStore, useStore } from "zustand";
import { z } from "zod";
import { registerDraftCleanup } from "../drafts/cleanup-registry";
import { attachmentToDraftUpload, type DraftUpload } from "../drafts/draft-upload";
import { defaultStorage } from "../platform/storage";
import type { Attachment, ChatQuotedMessage } from "../types";
import { createSafeId } from "../utils";
import { ChatReferenceSchema, type ChatReference } from "./document-reference";

const STORAGE_KEY = "multica_chat_prompt_stash";
const MAX_ENTRIES = 100;

export interface PromptStashScope {
  userId: string;
  workspaceId: string;
  workspaceSlug: string;
  draftKey: string;
}

export interface PromptStashInput {
  content: string;
  uploads?: readonly DraftUpload[];
  quotedMessage?: ChatQuotedMessage;
  references?: readonly ChatReference[];
}

export interface PromptStashEntry {
  id: string;
  createdAt: number;
  content: string;
  attachments: Attachment[];
  quotedMessage?: ChatQuotedMessage;
  references: ChatReference[];
}

export type PromptStashSaveResult = "saved" | "empty" | "uploads_pending" | "full" | "unavailable";

export interface PromptStash {
  entries: readonly PromptStashEntry[];
  unavailable: boolean;
  save(input: PromptStashInput): PromptStashSaveResult;
  remove(id: string): boolean;
}

// Whitelist draft fields. Upload responses can also carry short-lived signed
// links, and quoted messages must never restore a reply or approval binding.
const entrySchema = z.object({
  id: z.string().uuid(),
  createdAt: z.number().int().nonnegative(),
  content: z.string(),
  attachments: z.array(z.object({
    id: z.string().min(1),
    workspace_id: z.string(),
    uploader_type: z.literal("member"),
    uploader_id: z.string(),
    chat_session_id: z.string().nullable(),
    chat_message_id: z.string().nullable(),
    issue_id: z.string().nullable(),
    comment_id: z.string().nullable(),
    filename: z.string(),
    url: z.string(),
    markdown_url: z.string().default(""),
    download_url: z.literal("").default(""),
    content_type: z.string(),
    size_bytes: z.number().int().nonnegative(),
    created_at: z.string(),
    width: z.number().optional(),
    height: z.number().optional(),
  })),
  quotedMessage: z.object({
    id: z.string().min(1),
    role: z.enum(["user", "assistant"]).optional(),
    content: z.string().optional(),
    attachment_name: z.string().optional(),
    unavailable: z.boolean().optional(),
  }).optional(),
  references: z.array(ChatReferenceSchema),
});

function entryForScope(value: unknown, scope: PromptStashScope): PromptStashEntry | undefined {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) return;
  const entry = parsed.data;
  if (entry.attachments.some(file => file.workspace_id !== scope.workspaceId || file.uploader_id !== scope.userId ||
    (file.chat_session_id !== null && file.chat_session_id !== scope.draftKey))) return;
  if (entry.references.some(ref => (ref.source && ref.source.workspaceId !== scope.workspaceId) ||
    (ref.messageSource && ref.messageSource.workspaceId !== scope.workspaceId))) return;
  return entry;
}

// One key per prompt keeps simultaneous saves in different windows independent.
// The slug is for cleanup. A recycled slug cannot grant access to old entries.
function keysFor(prefix: string) {
  if (!defaultStorage.keys) throw new Error("Unable to list drafts");
  return defaultStorage.keys().filter(key => key.startsWith(prefix));
}

const listeners = new Set<(prefix: string | null) => void>();
registerDraftCleanup({
  storageKey: STORAGE_KEY,
  workspaceScoped: true,
  resetInMemory: () => listeners.forEach(listener => listener(null)),
});

function createStash(scope: PromptStashScope | null) {
  const prefix = scope
    ? `${STORAGE_KEY}:${scope.workspaceSlug}:${JSON.stringify([scope.userId, scope.workspaceId, scope.draftKey])}:`
    : "";
  let active = false;
  const notify = () => listeners.forEach(listener => listener(prefix));
  const store = createStore<PromptStash>(() => ({
    entries: [],
    unavailable: !scope,
    save({ content, uploads = [], quotedMessage, references = [] }) {
      if (!active || !scope) return "unavailable";
      const attachments: Attachment[] = [];
      for (const upload of uploads) {
        if (upload.status !== "uploaded") return "uploads_pending";
        attachments.push(attachmentToDraftUpload(upload.attachment).attachment);
      }
      if (!content.trim() && !attachments.length && !quotedMessage && !references.length) return "empty";
      try {
        if (keysFor(prefix).length >= MAX_ENTRIES) return "full";
        const entry = entryForScope({
          id: createSafeId(), createdAt: Date.now(), content, attachments, quotedMessage, references,
        }, scope);
        if (!entry) return "unavailable";
        const key = prefix + entry.id;
        const data = JSON.stringify(entry);
        defaultStorage.setItem(key, data);
        // Only acknowledge a durable write. The caller can now clear its editor.
        if (defaultStorage.getItem(key) !== data) return "unavailable";
      } catch {
        return "unavailable";
      }
      notify();
      return "saved";
    },
    remove(id) {
      if (!active || !store.getState().entries.some(entry => entry.id === id)) return false;
      try {
        defaultStorage.removeItem(prefix + id);
        if (defaultStorage.getItem(prefix + id) !== null) return false;
      } catch {
        return false;
      }
      notify();
      return true;
    },
  }));

  function subscribe() {
    if (!scope) return;
    active = true;
    const refresh = (changed: string | null) => {
      if (changed === null) {
        active = false;
        store.setState({ entries: [], unavailable: true });
        return;
      }
      if (!active || changed !== prefix) return;
      try {
        const entries: PromptStashEntry[] = [];
        const keys = keysFor(prefix);
        if (!keys.length && !store.getState().entries.length && !store.getState().unavailable) return;
        for (const key of keys) {
          const raw = defaultStorage.getItem(key);
          if (!raw) continue;
          try {
            const entry = entryForScope(JSON.parse(raw), scope);
            if (entry && prefix + entry.id === key) entries.push(entry);
          } catch {
            // An unreadable entry must not hide its siblings or be overwritten.
          }
        }
        entries.sort((a, b) => b.createdAt - a.createdAt);
        store.setState({ entries, unavailable: false });
      } catch {
        store.setState({ entries: [], unavailable: true });
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(prefix)) refresh(prefix);
    };
    refresh(prefix);
    listeners.add(refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      active = false;
      listeners.delete(refresh);
      window.removeEventListener("storage", onStorage);
    };
  }
  return { store, subscribe };
}

export function usePromptStash(scope: PromptStashScope | null): PromptStash {
  const { userId, workspaceId, workspaceSlug, draftKey } = scope ?? {};
  const stash = useMemo(
    () => createStash(userId && workspaceId && workspaceSlug && draftKey
      ? { userId, workspaceId, workspaceSlug, draftKey } : null),
    [userId, workspaceId, workspaceSlug, draftKey],
  );
  useEffect(() => stash.subscribe(), [stash]);
  return useStore(stash.store);
}
