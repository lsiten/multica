import { Alert } from "react-native";
import { useNavigation } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { useAuthStore } from "@/data/auth-store";
import { useT } from "@/lib/i18n";

export function useDraftGuard(dirty: boolean, saving: boolean, message: string) {
  const { t } = useT("common");
  const navigation = useNavigation();
  const signedIn = useAuthStore((s) => !!s.user);
  usePreventRemove(signedIn && (dirty || saving), ({ data }) => {
    if (saving) return;
    Alert.alert(message, undefined, [
      { text: t("actions.cancel"), style: "cancel" },
      {
        text: t("actions.discard"),
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });
}
