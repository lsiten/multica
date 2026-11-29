/**
 * Right-side actions for the Chat tab header:
 *   - Files: only when an active session exists.
 *   - ⋯ (session menu): only when an active session exists.
 *   - + (new chat): always shown.
 *
 * Both are RNR `<Button variant="ghost" size="icon">` via IconButton, so
 * touch feedback / sizing / dark-mode tinting are all consistent with the
 * rest of the header toolbar.
 */
import { IconButton } from "@/components/ui/icon-button";
import { useT } from "@/lib/i18n";
import { router } from "expo-router";

interface Props {
  showMore: boolean;
  onMorePress: () => void;
  onNewPress: () => void;
  filesSession?: { readonly workspace: string; readonly sessionId: string };
}

export function ChatSessionActions({
  showMore,
  onMorePress,
  onNewPress,
  filesSession,
}: Props) {
  const { t } = useT("chat");
  return (
    <>
      {filesSession && (
        <IconButton
          name="folder-outline"
          accessibilityLabel={t("runtime_files.title")}
          onPress={() => router.push({
            pathname: "/[workspace]/chat-files/[sessionId]",
            params: filesSession,
          })}
        />
      )}
      {showMore ? (
        <IconButton
          name="ellipsis-horizontal"
          onPress={onMorePress}
          accessibilityLabel={t("a11y.session_actions")}
        />
      ) : null}
      <IconButton
        name="add"
        iconSize={24}
        onPress={onNewPress}
        accessibilityLabel={t("a11y.new_chat")}
      />
    </>
  );
}
