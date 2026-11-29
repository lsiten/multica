import { useEffect, useRef, useState } from "react";
import { AppState, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { canUseNativePeerConnection } from "@/data/native-workspace-rtc";
import { WorkspaceDownloadSelectionChangedError, type ProjectDirectorySource, type WorkspacePreviewDownloadPin, type WorkspacePreviewSelection } from "@/data/project-directory";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useT } from "@/lib/i18n";

export function ProjectFileDownloadAction({ source, path, selection, pin }: {
  readonly source: ProjectDirectorySource;
  readonly path: string;
  readonly selection?: Omit<WorkspacePreviewSelection, "path">;
  readonly pin?: WorkspacePreviewDownloadPin;
}) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [saved, setSaved] = useState<{ readonly uri: string; readonly epoch: number }>();
  const [failure, setFailure] = useState<"download" | "revision" | "share">();

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") active.current?.abort();
    });
    return () => {
      subscription.remove();
      active.current?.abort();
      active.current = null;
    };
  }, []);

  if (!canUseNativePeerConnection()) return null;

  const download = async () => {
    if (active.current) return;
    const epoch = currentSessionEpoch();
    const controller = new AbortController();
    active.current = controller;
    setDownloading(true);
    setFailure(undefined);
    try {
      const { downloadProjectFile } = await import("@/data/project-file-download");
      const uri = await downloadProjectFile(source, path, controller.signal, selection, pin,
        client.getQueryData(runtimeListOptions(source.workspaceId).queryKey));
      if (!controller.signal.aborted && !sessionEpochChanged(epoch)) setSaved({ uri, epoch });
    } catch (error) {
      if (!controller.signal.aborted && !sessionEpochChanged(epoch)) {
        setFailure(error instanceof WorkspaceDownloadSelectionChangedError ? "revision" : "download");
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setDownloading(false);
      }
    }
  };

  const share = async () => {
    if (!saved || sessionEpochChanged(saved.epoch)) return;
    setFailure(undefined);
    try {
      const { shareAsync } = await import("expo-sharing");
      if (sessionEpochChanged(saved.epoch)) return;
      await shareAsync(saved.uri);
    } catch {
      if (!sessionEpochChanged(saved.epoch)) setFailure("share");
    }
  };

  return (
    <View className="gap-2 border-b border-border px-4 py-2">
      <View className="flex-row flex-wrap items-center gap-2">
        <Button variant="outline" onPress={downloading ? () => active.current?.abort() : saved ? () => void share() : () => void download()}>
          <Text>{t(downloading ? "common:actions.cancel" : saved ? "resources.files.save_download" : "resources.files.download")}</Text>
        </Button>
        {downloading && <Text className="text-sm text-muted-foreground" accessibilityLiveRegion="polite">{t("resources.files.downloading")}</Text>}
      </View>
      {failure && <Text className="text-sm text-destructive" accessibilityRole="alert">
        {t(failure === "revision" ? "resources.files.download_revision_changed" :
          failure === "share" ? "resources.files.save_download_failed" : "resources.files.download_failed")}
      </Text>}
    </View>
  );
}
