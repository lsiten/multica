"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useAuthStore } from "@multica/core/auth";
import { usePromptStash, type PromptStashEntry, type PromptStashInput } from "@multica/core/chat/prompt-stash";
import { getCurrentSlug, getCurrentWsId } from "@multica/core/platform";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { DropdownMenuItem, DropdownMenuShortcut } from "@multica/ui/components/ui/dropdown-menu";
import { Bookmark, History, Trash2 } from "@multica/ui/icons";
import { ShortcutKeycaps } from "../../common/shortcut-keycaps";
import { useLocale, useT } from "../../i18n";

const stashShortcut = {
  key: "s",
  modifiers: { primary: true, control: false, meta: false, alt: false, shift: false },
};

export function useChatPromptStash(options: {
  workspaceId?: string;
  draftKey: string;
  hasDraft: boolean;
  blocked: () => boolean;
  read: () => PromptStashInput;
  clear: () => void;
  restore: (entry: PromptStashEntry) => boolean;
}) {
  const { t } = useT("chat");
  const { workspaceId, draftKey } = options;
  const userId = useAuthStore.getState?.().user?.id;
  const workspaceSlug = getCurrentSlug();
  const enabled = !!userId && !!workspaceSlug && !!workspaceId && workspaceId === getCurrentWsId();
  const stash = usePromptStash(enabled ? { userId, workspaceId, workspaceSlug, draftKey } : null);
  const [opened, setOpened] = useState<string | null>(null);
  const identity = JSON.stringify([userId, workspaceId, draftKey]);
  const count = stash.entries.length;
  const close = () => setOpened(null);
  if (!enabled) return null;

  function canChangeDraft() {
    if (getCurrentWsId() !== workspaceId || getCurrentSlug() !== workspaceSlug ||
        useAuthStore.getState?.().user?.id !== userId || stash.unavailable) {
      toast.error(t($ => $.stash.unavailable));
      return false;
    }
    if (options.blocked()) {
      toast.info(t($ => $.stash.busy));
      return false;
    }
    return true;
  }

  function remove(id: string) {
    if (!stash.remove(id)) toast.error(t($ => $.stash.remove_failed));
    else if (count === 1) close();
  }

  function restore(entry: PromptStashEntry) {
    if (!canChangeDraft()) return;
    if (!options.restore(entry)) {
      toast.info(t($ => $.stash.occupied));
      return;
    }
    close();
    remove(entry.id);
  }

  function stashOrRecall() {
    if (!canChangeDraft()) return;
    switch (stash.save(options.read())) {
      case "saved":
        options.clear();
        toast.success(t($ => $.stash.saved));
        return;
      case "empty":
        if (count === 1) restore(stash.entries[0]!);
        else if (count > 1) setOpened(identity);
        else toast.info(t($ => $.stash.empty));
        return;
      case "uploads_pending":
        return void toast.info(t($ => $.stash.busy));
      case "full":
        return void toast.error(t($ => $.stash.full));
      case "unavailable":
        return void toast.error(t($ => $.stash.unavailable));
    }
  }

  return {
    stashOrRecall,
    actions: <StashActions hasDraft={options.hasDraft} count={count} save={stashOrRecall} open={() => setOpened(identity)} />,
    dialog: opened === identity && count > 0 &&
      <StashDialog entries={stash.entries} close={close} remove={remove} restore={restore} />,
  };
}

function StashActions({ hasDraft, count, save, open }: {
  hasDraft: boolean;
  count: number;
  save: () => void;
  open: () => void;
}) {
  const { t } = useT("chat");
  return (
    <>
      <DropdownMenuItem onClick={save} disabled={!hasDraft}>
        <Bookmark />
        {t($ => $.stash.save)}
        {hasDraft && <DropdownMenuShortcut><ShortcutKeycaps shortcut={stashShortcut} decorative /></DropdownMenuShortcut>}
      </DropdownMenuItem>
      {count > 0 && (
        <DropdownMenuItem onClick={open}>
          <History />
          {t($ => $.stash.list, { count })}
          {!hasDraft && <DropdownMenuShortcut><ShortcutKeycaps shortcut={stashShortcut} decorative /></DropdownMenuShortcut>}
        </DropdownMenuItem>
      )}
    </>
  );
}

function StashDialog({ entries, close, remove, restore }: {
  entries: readonly PromptStashEntry[];
  close: () => void;
  remove: (id: string) => void;
  restore: (entry: PromptStashEntry) => void;
}) {
  const { t } = useT("chat");
  const { t: common } = useT("common");
  const locale = useLocale();
  const [deleting, setDeleting] = useState<string>();
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t($ => $.stash.list, { count: entries.length })}</DialogTitle>
          <DialogDescription>{t($ => $.stash.private)}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-80 divide-y overflow-y-auto">
          {entries.map(entry => {
            const preview = entry.content.trim() || entry.attachments[0]?.filename || entry.references[0]?.label ||
              entry.quotedMessage?.content || entry.quotedMessage?.attachment_name || t($ => $.stash.restore);
            return (
              <li key={entry.id} className="flex items-center gap-2 py-1">
                <button type="button" className="min-w-0 flex-1 rounded-md p-2 text-start hover:bg-accent"
                  onClick={() => restore(entry)} aria-label={t($ => $.stash.restore_named, { text: preview.slice(0, 80) })}>
                  <span className="line-clamp-2 break-words text-body">{preview}</span>
                  <span className="mt-1 block truncate text-caption text-muted-foreground">
                    {formatter.format(entry.createdAt)}
                    {entry.attachments.length > 0 && " · " + entry.attachments.map(a => a.filename).join(", ")}
                  </span>
                </button>
                {deleting === entry.id ? (
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setDeleting(undefined)}>{common($ => $.cancel)}</Button>
                    <Button size="sm" variant="destructive" onClick={() => { setDeleting(undefined); remove(entry.id); }}>
                      {common($ => $.delete)}
                    </Button>
                  </div>
                ) : (
                  <IconButton size="icon-sm" variant="ghost" label={t($ => $.stash.delete_named, { text: preview.slice(0, 80) })}
                    onClick={() => setDeleting(entry.id)}>
                    <Trash2 />
                  </IconButton>
                )}
              </li>
            );
          })}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
