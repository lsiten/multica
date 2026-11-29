/**
 * GitHub rows open the system browser. Local directory rows open the native
 * file browser. Long-press detaches a resource.
 */
import { ActivityIndicator, Alert, Linking, Pressable, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import type {
  GithubRepoResourceRef,
  ProjectResource,
} from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { projectResourcesOptions } from "@/data/queries/projects";
import { projectDirectoryReference } from "@/data/project-directory";
import { useDeleteProjectResource } from "@/data/mutations/projects";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useColorScheme } from "@/lib/use-color-scheme";
import { THEME } from "@/lib/theme";
import { useT } from "@/lib/i18n";

interface Props {
  projectId: string;
  onAdd: () => void;
  onOpenDirectory: (resourceId: string) => void;
}

export function ProjectResourcesSection({ projectId, onAdd, onOpenDirectory }: Props) {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { t } = useT("projects");
  const { data: resources, isLoading } = useQuery(
    projectResourcesOptions(wsId, projectId),
  );

  const onOpen = async (resource: ProjectResource) => {
    if (resource.resource_type === "local_directory") {
      onOpenDirectory(resource.id);
      return;
    }
    const url = getResourceUrl(resource);
    if (!url) return;
    const canOpen = await Linking.canOpenURL(url);
    if (canOpen) {
      await Linking.openURL(url);
    }
  };

  return (
    <View>
      <View className="flex-row items-center justify-between px-4 py-2 bg-background">
        <Text className="text-xs uppercase tracking-wider text-muted-foreground font-medium">
          {t("resources.title")}
        </Text>
        <Pressable onPress={onAdd} className="px-2 py-1 active:bg-secondary rounded-xs">
            <Text className="text-xs text-brand">{t("resources.add")}</Text>
        </Pressable>
      </View>
      {isLoading ? (
        <View className="px-4 py-4 items-center">
          <ActivityIndicator size="small" />
        </View>
      ) : !resources || resources.length === 0 ? (
        <View className="px-4 py-3">
          <Text className="text-sm text-muted-foreground/70">
            {t("resources.empty")}
          </Text>
        </View>
      ) : (
        resources.map((resource) => (
          <ResourceRow
            key={resource.id}
            resource={resource}
            onPress={() => onOpen(resource)}
          />
        ))
      )}
    </View>
  );
}

function ResourceRow({
  resource,
  onPress,
}: {
  resource: ProjectResource;
  onPress: () => void;
}) {
  const { colorScheme } = useColorScheme();
  const { t } = useT("projects");
  const directory = projectDirectoryReference(resource);
  const description = resource.resource_type === "local_directory"
    ? directory?.local_path ?? t("resources.local_directory")
    : describeResource(resource);
  const label = resource.label || directory?.label;
  const remove = useDeleteProjectResource(resource.project_id);
  const onLongPress = () => {
    if (remove.isPending) return;
    Alert.alert(
      t("resources.detach_title"),
      description,
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        {
          text: t("resources.detach"),
          style: "destructive",
          onPress: () => remove.mutate(resource.id),
        },
      ],
    );
  };
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityRole="button"
      disabled={remove.isPending}
      accessibilityState={{ disabled: remove.isPending, busy: remove.isPending }}
      delayLongPress={400}
      className="flex-row items-center gap-3 px-4 py-2.5 active:bg-secondary border-t border-border"
    >
      {remove.isPending ? (
        <ActivityIndicator size="small" />
      ) : (
        <Ionicons
          name={iconFor(resource.resource_type)}
          size={16}
          color={THEME[colorScheme].mutedForeground}
        />
      )}
      <View className="flex-1">
        <Text className="text-sm text-foreground" numberOfLines={1}>
          {label || description}
        </Text>
        {label ? (
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {description}
          </Text>
        ) : null}
        {/* Its own line rather than appended to the URL: a custom label already
            takes the first slot, and this is the one project setting that
            silently changes what every task starts from. */}
        {checkoutRefOf(resource) ? (
          <View className="flex-row items-center gap-1">
            <Ionicons
              name="git-branch-outline"
              size={11}
              color={THEME[colorScheme].mutedForeground}
            />
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {checkoutRefOf(resource)}
            </Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function iconFor(type: string): keyof typeof Ionicons.glyphMap {
  if (type === "github_repo") return "logo-github";
  if (type === "local_directory") return "folder-outline";
  return "link-outline";
}

function getResourceUrl(resource: ProjectResource): string | null {
  if (resource.resource_type === "github_repo") {
    const ref = resource.resource_ref as GithubRepoResourceRef | undefined;
    return ref?.url ?? null;
  }
  // Unknown type — try a `.url` field as a generic fallback.
  const ref = resource.resource_ref as { url?: unknown } | undefined;
  return typeof ref?.url === "string" ? ref.url : null;
}

function describeResource(resource: ProjectResource): string {
  return getResourceUrl(resource) ?? resource.resource_type;
}

/**
 * The repo's pinned checkout ref, or null when tasks use the default branch.
 *
 * Matches the web/desktop badge in
 * packages/views/projects/components/project-resources-section.tsx — a ref set
 * on any client has to be visible on every client, or the two disagree about
 * what the project is configured to do.
 */
function checkoutRefOf(resource: ProjectResource): string | null {
  if (resource.resource_type !== "github_repo") return null;
  const ref = resource.resource_ref as GithubRepoResourceRef | undefined;
  const value = ref?.ref?.trim();
  return value ? value : null;
}
