"use client";

import type React from "react";
import { useMemo } from "react";
import {
  Bell,
  Blocks,
  Brain,
  FileText,
  Network,
  CreditCard,
  Download,
  FolderGit2,
  HardDrive,
  Keyboard,
  MessagesSquare,
  Mic,
  Palette,
  Plug,
  Server,
  Settings,
  SlidersHorizontal,
  Tags,
  Terminal,
  User,
  Users,
  Workflow,
  Wifi,
  Zap,
} from "@multica/ui/icons";
import { useFeatureEnabled } from "@multica/core/config";
import {
  BILLING_WORKSPACE_SUBSCRIPTIONS_FLAG,
  PLUGINS_V1_FLAG,
} from "@multica/core/feature-flags";
import { useCurrentWorkspace } from "@multica/core/paths";
import type { MemberRole } from "@multica/core/types";
import {
  getSecretScanningExtension,
  useSecretScanningSettingsLabel,
} from "../../extensions";
import { useT } from "../../i18n";
import { isDesktopShell } from "../../platform/local-directory";

export type SettingsScopeKey = "personal" | "workspace" | "device";

export type DesktopSettingsTabValue = "application" | "daemon" | "storage" | "network" | "updates";

export interface SettingsTabMeta {
  value: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  wide?: boolean;
  /** Owners and admins manage it; members see a read-only page. */
  adminOnly?: boolean;
}

export interface DesktopDeviceSettingsTabMeta extends SettingsTabMeta {
  value: DesktopSettingsTabValue;
}

export interface SettingsSubgroupMeta {
  key: string;
  label?: string;
  entries: SettingsTabMeta[];
}

export interface SettingsScopeGroupMeta {
  key: SettingsScopeKey;
  label: string;
  /** Nav heading of the unlabeled first subgroup, when it differs from `label`. */
  navLabel?: string;
  subgroups: SettingsSubgroupMeta[];
}

export interface VisibleSettingsTab extends SettingsTabMeta {
  scopeKey: SettingsScopeKey;
  /** Scope label for SettingsPage paths (uses workspace name for workspace scope). */
  scopeLabel: string;
  /** Short scope heading ("Personal" / "Workspace" / "This device"). */
  scopeNavLabel: string;
}

export interface UseVisibleSettingsTabsOptions {
  role: MemberRole | null;
  /**
   * Explicit device tabs supplied by the host (e.g. `SettingsPage`). When
   * omitted, desktop shells automatically include the built-in device tabs.
   */
  extraDeviceTabs?: readonly SettingsTabMeta[];
}

/**
 * Metadata for the desktop-only device settings tabs. Shared between
 * `DesktopSettingsRoute` (which attaches each tab's panel) and `⌘K` search
 * (which runs before the lazy settings route has loaded).
 */
export function useDesktopDeviceSettingsTabs(): DesktopDeviceSettingsTabMeta[] {
  const { t } = useT("settings");
  return useMemo(
    (): DesktopDeviceSettingsTabMeta[] => [
      ...(process.env.NODE_ENV === "development" ? [] : [{
        value: "application" as const,
        label: t(($) => $.desktop.application.title),
        icon: Settings,
      }]),
      {
        value: "daemon",
        label: t(($) => $.desktop.daemon.title),
        icon: Terminal,
      },
      {
        value: "storage",
        label: t(($) => $.desktop.storage.title),
        icon: HardDrive,
      },
      {
        value: "network",
        label: t(($) => $.desktop.network.title),
        icon: Wifi,
      },
      {
        value: "updates",
        label: t(($) => $.desktop.tabs.updates),
        icon: Download,
      },
    ],
    [t],
  );
}

/**
 * Single source of truth for the settings tabs visible to the current user
 * under active feature flags, extensions, role, and platform. Consumed by both
 * `SettingsPage` and `⌘K` so their visibility rules can never diverge.
 */
export function useVisibleSettingsTabs({
  role,
  extraDeviceTabs,
}: UseVisibleSettingsTabsOptions): {
  groups: SettingsScopeGroupMeta[];
  tabs: VisibleSettingsTab[];
  tabByValue: ReadonlyMap<string, VisibleSettingsTab>;
} {
  const { t } = useT("settings");
  const workspace = useCurrentWorkspace();
  const workspaceName = workspace?.name ?? t(($) => $.page.workspace_fallback);
  const pluginsEnabled = useFeatureEnabled(PLUGINS_V1_FLAG, false);
  const billingEnabled = useFeatureEnabled(
    BILLING_WORKSPACE_SUBSCRIPTIONS_FLAG,
    false,
  );
  const secretScanning = getSecretScanningExtension()?.settings;
  const secretScanningLabel = useSecretScanningSettingsLabel();
  const desktopDeviceTabs = useDesktopDeviceSettingsTabs();
  const desktopShell = isDesktopShell();
  const isGuest = role === "guest";
  const canReadDecisionLogs = role === "owner" || role === "admin";

  return useMemo(() => {
    const hostDeviceTabs =
      extraDeviceTabs !== undefined
        ? extraDeviceTabs
        : desktopShell
          ? desktopDeviceTabs
          : [];
    const entry = (
      value: string,
      label: string,
      icon: SettingsTabMeta["icon"],
      options: { wide?: boolean; adminOnly?: boolean } = {},
    ): SettingsTabMeta => ({ value, label, icon, ...options });

    // Web transcribes through a runtime. Desktop also offers local models
    // and history inside the same tab, next to its daemon settings.
    const deviceEntries: SettingsTabMeta[] = [...hostDeviceTabs];
    const afterDaemon = deviceEntries.findIndex(tab => tab.value === "daemon") + 1;
    deviceEntries.splice(afterDaemon, 0, entry("voice-input", t(($) => $.page.tabs.voice_input), Mic));

    const scopeGroups: SettingsScopeGroupMeta[] = [
      {
        key: "personal",
        label: t(($) => $.page.groups.personal),
        subgroups: [
          {
            key: "personal",
            entries: [
              entry("profile", t(($) => $.page.tabs.profile), User),
              entry(
                "preferences",
                t(($) => $.page.tabs.preferences),
                SlidersHorizontal,
              ),
              entry("appearance", t(($) => $.page.tabs.appearance), Palette),
              entry("notifications", t(($) => $.page.tabs.notifications), Bell),
              entry("shortcuts", t(($) => $.page.tabs.shortcuts), Keyboard),
              entry("access", t(($) => $.page.tabs.access), Plug),
            ],
          },
        ],
      },
      {
        key: "workspace",
        label: workspaceName,
        navLabel: t(($) => $.page.groups.workspace),
        subgroups: [
          {
            key: "workspace",
            entries: [
              entry("workspace", t(($) => $.page.tabs.general), Settings, {
                adminOnly: true,
              }),
              entry("members", t(($) => $.page.tabs.members), Users, {
                adminOnly: true,
                wide: true,
              }),
              ...(secretScanning
                ? [
                    entry(
                      secretScanning.value,
                      secretScanningLabel,
                      secretScanning.icon,
                      { adminOnly: true },
                    ),
                  ]
                : []),
              ...(billingEnabled
                ? [
                    entry("billing", t(($) => $.page.tabs.billing), CreditCard, {
                      wide: true,
                    }),
                  ]
                : []),
            ],
          },
          {
            key: "issues",
            label: t(($) => $.page.groups.issues),
            entries: [
              entry("workflows", t(($) => $.page.tabs.workflows), Workflow, {
                wide: true,
              }),
              entry("taxonomy", t(($) => $.page.tabs.taxonomy), Tags, {
                wide: true,
              }),
              entry("quick-actions", t(($) => $.page.tabs.quick_actions), Zap, {
                wide: true,
              }),
            ],
          },
          {
            key: "connections",
            label: t(($) => $.page.groups.connections),
            entries: [
              entry("environments", t(($) => $.environments.title), Server, { wide: true }),
              entry("mirror-network", t(($) => $.mirror_network.title), Network, { adminOnly: true, wide: true }),
              entry("jev", t(($) => $.page.tabs.jev), Brain, { adminOnly: true }),
              ...(canReadDecisionLogs
                ? [entry("jev-logs", t(($) => $.jev_logs.title), FileText, { adminOnly: true, wide: true })]
                : []),
              entry("code", t(($) => $.page.tabs.code), FolderGit2, {
                adminOnly: true,
              }),
              entry(
                "channels",
                t(($) => $.page.tabs.channels),
                MessagesSquare,
              ),
              entry("mcp", t(($) => $.page.tabs.mcp), Server, {
                adminOnly: true,
              }),
              ...(pluginsEnabled
                ? [
                    entry("plugins", t(($) => $.page.tabs.plugins), Blocks, {
                      adminOnly: true,
                    }),
                  ]
                : []),
            ],
          },
        ],
      },
      {
        key: "device",
        label: t(($) => $.page.groups.device),
        subgroups: [{ key: "device", entries: deviceEntries }],
      },
    ];

    const groups = isGuest
      ? scopeGroups.filter((group) => group.key !== "workspace")
      : scopeGroups;
    const tabs: VisibleSettingsTab[] = [];
    const tabByValue = new Map<string, VisibleSettingsTab>();
    for (const group of groups) {
      const scopeNavLabel = group.navLabel ?? group.label;
      for (const subgroup of group.subgroups) {
        for (const item of subgroup.entries) {
          const tab: VisibleSettingsTab = {
            ...item,
            scopeKey: group.key,
            scopeLabel: group.label,
            scopeNavLabel,
          };
          tabs.push(tab);
          tabByValue.set(tab.value, tab);
        }
      }
    }
    return { groups, tabs, tabByValue };
  }, [
    billingEnabled,
    canReadDecisionLogs,
    desktopDeviceTabs,
    desktopShell,
    extraDeviceTabs,
    isGuest,
    pluginsEnabled,
    secretScanning,
    secretScanningLabel,
    t,
    workspaceName,
  ]);
}
