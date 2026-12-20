import { useState } from "react";
import { Pressable } from "react-native";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import type { ChatScopeChoice, useChatScope } from "@/data/queries/chat-scope";
import { useT } from "@/lib/i18n";

export function ChatScopeFields({
  scope,
  setChoice,
}: {
  scope: ReturnType<typeof useChatScope>;
  setChoice: (choice: ChatScopeChoice) => void;
}) {
  const { t } = useT("collaboration");
  const [query, setQuery] = useState("");
  const options = scope.availableProjects.filter((item) =>
    item.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const chooseProject = (id: string | null) =>
    setChoice({ key: scope.key, projectId: id, squadId: scope.squadId });
  return (
    <>
      {scope.availableSquads.length > 0 && (
        <Text accessibilityRole="header" className="mt-2 text-sm text-muted-foreground">
          {t("chat.squad")}
        </Text>
      )}
      {scope.availableSquads.map((squad) => (
        <Pressable
          key={squad.id}
          accessibilityRole="radio"
          accessibilityState={{ checked: squad.id === scope.squadId }}
          onPress={() => setChoice({ key: scope.key, squadId: squad.id, projectId: scope.projectId })}
          className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
        >
          <Text className={squad.id === scope.squadId ? "font-semibold text-brand" : ""}>{squad.name}</Text>
        </Pressable>
      ))}
      <Text accessibilityRole="header" className="mb-2 mt-4 text-sm text-muted-foreground">
        {t("chat.project")}
      </Text>
      {scope.needsSquad ? (
        <Text className="text-muted-foreground">{t("chat.selectSquad")}</Text>
      ) : (
        <>
          <TextField
            value={query}
            onChangeText={setQuery}
            placeholder={t("search")}
            accessibilityLabel={t("search")}
          />
          {!scope.needsProject && (
            <Pressable
              accessibilityRole="radio"
              accessibilityState={{ checked: !scope.projectId }}
              className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
              onPress={() => chooseProject(null)}
            >
              <Text className={!scope.projectId ? "font-semibold text-brand" : ""}>
                {t("chat.workspace")}
              </Text>
            </Pressable>
          )}
          {options.map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: item.id === scope.projectId }}
              className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
              onPress={() => chooseProject(item.id)}
            >
              <Text className={item.id === scope.projectId ? "font-semibold text-brand" : ""}>
                {item.title}
              </Text>
            </Pressable>
          ))}
          {!options.length && (
            <Text className="mt-3 text-muted-foreground">{t(query ? "empty" : "chat.noScope")}</Text>
          )}
        </>
      )}
      {scope.invalid && (
        <Button
          variant="ghost"
          onPress={() => setChoice({ key: scope.key, projectId: null, squadId: null })}
        >
          <Text>{t("chat.clear")}</Text>
        </Button>
      )}
    </>
  );
}
