"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { WorkspaceDownloadSource } from "@multica/core/api/workspace-download";
import { Button } from "@multica/ui/components/ui/button";
import { Download, X } from "@multica/ui/icons";
import { useT } from "../../i18n";
import { MAX_DOWNLOAD_BYTES, receiveWorkspaceDownload, saveWorkspaceDownload, WorkspaceDownloadError } from "../../platform/workspace-download";

export function WorkspaceDownloadButton({ workspaceId, source, resolveSource, filename, size, onRevisionChanged }: {
  readonly workspaceId: string;
  readonly source: WorkspaceDownloadSource | null;
  readonly resolveSource?: (signal: AbortSignal) => Promise<WorkspaceDownloadSource>;
  readonly filename: string;
  readonly size?: number;
  readonly onRevisionChanged?: () => void;
}) {
  const { t } = useT("chat");
  const active = useRef<AbortController | null>(null);
  const [downloading, setDownloading] = useState(false);
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  const download = async () => {
    if (active.current) return;
    if (!source && !resolveSource) {
      toast.error(t(($) => $.doc_mode.download_unavailable));
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setDownloading(true);
    try {
      let destination: FileSystemFileHandle | undefined;
      if ((size === undefined || size > MAX_DOWNLOAD_BYTES) &&
          "showSaveFilePicker" in window && typeof window.showSaveFilePicker === "function") {
        let picked: unknown;
        try {
          picked = await window.showSaveFilePicker({ suggestedName: filename });
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
          if (!(error instanceof DOMException) || error.name !== "SecurityError") throw error;
        }
        if (typeof FileSystemFileHandle !== "undefined" && picked instanceof FileSystemFileHandle) destination = picked;
      }
      controller.signal.throwIfAborted();
      const target = source ?? await resolveSource?.(controller.signal);
      controller.signal.throwIfAborted();
      if (!target) throw new WorkspaceDownloadError("unavailable");
      if (destination) {
        await saveWorkspaceDownload(workspaceId, target, destination, controller.signal);
        return;
      }
      const blob = await receiveWorkspaceDownload(workspaceId, target, controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.download = filename;
      link.href = url;
      try {
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof WorkspaceDownloadError ? error.reason : "connection";
      switch (reason) {
        case "revision_changed":
          onRevisionChanged?.();
          toast.error(t(($) => $.doc_mode.download_revision_changed));
          break;
        case "unavailable":
          toast.error(t(($) => $.doc_mode.download_unavailable));
          break;
        case "too_large":
          toast.error(t(($) => $.doc_mode.download_too_large));
          break;
        case "integrity":
          toast.error(t(($) => $.doc_mode.download_integrity));
          break;
        case "connection":
          toast.error(t(($) => $.doc_mode.download_failed));
          break;
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setDownloading(false);
      }
    }
  };

  return downloading ? (
    <Button variant="secondary" size="sm" className="gap-1.5" onClick={() => {
      active.current?.abort();
      active.current = null;
      setDownloading(false);
    }}>
      <X className="size-4" />
      {t(($) => $.doc_mode.cancel_download)}
    </Button>
  ) : (
    <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => { void download(); }}>
      <Download className="size-4" />
      {t(($) => $.doc_mode.download)}
    </Button>
  );
}
