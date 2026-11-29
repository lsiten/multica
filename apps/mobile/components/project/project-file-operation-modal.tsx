import { useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { WorkspaceFileOperation } from "@multica/core/types/workspace-file-operation";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { mobileProjectFileOperationSchema } from "@/data/project-file-operation";
import { useT } from "@/lib/i18n";

export type ProjectPathAction =
  | { readonly kind: "create_file" | "create_directory" }
  | { readonly kind: "move"; readonly path: string; readonly fileId: string };

type Props = {
  readonly action: ProjectPathAction;
  readonly folder: string;
  readonly onClose: () => void;
  readonly onSubmit: (operation: WorkspaceFileOperation) => void;
};

export function ProjectFileOperationModal({ action, folder, onClose, onSubmit }: Props) {
  const { t } = useT("projects");
  const [value, setValue] = useState(action.kind === "move" ? action.path : "");
  const [invalid, setInvalid] = useState(false);
  const title = t(action.kind === "move" ? "file_operations.move" :
    action.kind === "create_directory" ? "file_operations.new_folder" : "file_operations.new_file");
  const fieldLabel = action.kind === "move" ? t("file_operations.destination") : t("common:fields.name");
  const submit = () => {
    const path = action.kind === "move" || !folder ? value : `${folder}/${value}`;
    const operation = action.kind === "move"
      ? { kind: "move", path: action.path, destination: path, expected_file_id: action.fileId }
      : { kind: action.kind, path };
    const parsed = mobileProjectFileOperationSchema.safeParse(operation);
    if (!parsed.success || (action.kind !== "move" && value.includes("/"))) {
      setInvalid(true);
      return;
    }
    onSubmit(parsed.data);
  };

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
          <Text className="flex-1 font-semibold" accessibilityRole="header">{title}</Text>
          <Button variant="ghost" onPress={onClose}><Text>{t("common:actions.cancel")}</Text></Button>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-3 px-4 py-4">
          <Text className="text-sm font-medium">{fieldLabel}</Text>
          <TextField
            accessibilityLabel={fieldLabel}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={4096}
            value={value}
            onChangeText={(text) => { setValue(text); setInvalid(false); }}
            onSubmitEditing={submit}
            invalid={invalid}
          />
          {invalid && <Text className="text-sm text-destructive" accessibilityLiveRegion="polite">{t("file_operations.invalid_path")}</Text>}
          <Button onPress={submit} disabled={!value}>
            <Text>{action.kind === "move" ? t("file_operations.move_submit") : t("common:actions.create")}</Text>
          </Button>
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
