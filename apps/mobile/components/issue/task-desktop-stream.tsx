import type { MirrorSourceBinding } from "@multica/core/types/vscreen";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";

export type TaskDesktopStreamProps = ({ readonly taskId: string; runtimeView?: never } | { readonly runtimeView: true; taskId?: never }) & {
  readonly binding: MirrorSourceBinding;
  readonly disconnect?: () => void;
  readonly chatId?: string; readonly agentName?: string; readonly runtimeName?: string;

  readonly accountId: string;
  readonly label: string;
};

export function TaskDesktopStream(_props: TaskDesktopStreamProps) {
  const { t } = useT("common");
  return <Text className="px-2 py-2 text-sm text-muted-foreground">{t("task_preview.unavailable")}</Text>;
}
