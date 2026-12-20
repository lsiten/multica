import { useEffect, useState } from "react";
import { create } from "zustand";
import { queryOptions } from "@tanstack/react-query";
import { router } from "expo-router";
import { api } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { createRequestId } from "@/lib/request-id";

export const meetingKeys = {
  all: (ws: string) => ["meetings", ws] as const,
  detail: (ws: string, id: string) => ["meetings", ws, "detail", id] as const,
};
export const meetingList = (ws: string, filters: Parameters<typeof api.listMeetings>[1]) =>
  queryOptions({
    queryKey: [...meetingKeys.all(ws), "list", filters] as const,
    queryFn: ({ signal }) => api.listMeetings(ws, filters, signal),
    enabled: !!ws,
    staleTime: 10000,
    refetchInterval: 30000,
  });
export const meetingDetail = (ws: string, id: string) =>
  queryOptions({
    queryKey: meetingKeys.detail(ws, id),
    queryFn: ({ signal }) => api.getMeeting(ws, id, signal),
    enabled: !!ws && !!id,
    refetchInterval: (query) =>
      ["recording", "paused"].includes(query.state.data?.status ?? "") ? 10_000 : false,
  });

export type MeetingChoice = "agent" | "project" | "recipient" | "editProject";
type Choice = Partial<Record<MeetingChoice, string>>;
export const useMeetingPicker = create<{ selections: Record<string, Choice> }>(() => ({ selections: {} }));

export function useMeetingChoices() {
  const [nonce] = useState(createRequestId);
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId ?? "");
  const user = useAuthStore((s) => s.user?.id);
  const key = JSON.stringify([user, ws, nonce]);
  const choices = useMeetingPicker((s) => s.selections[key]);
  useEffect(
    () => () => {
      useMeetingPicker.setState(({ selections }) => {
        const next = { ...selections };
        delete next[key];
        return { selections: next };
      });
    },
    [key],
  );
  const set = (kind: MeetingChoice, value: string) => {
    useMeetingPicker.setState(({ selections }) => ({
      selections: {
        ...selections,
        [key]: { ...selections[key], [kind]: value },
      },
    }));
  };
  const pick = (kind: MeetingChoice, current?: string) => {
    if (slug)
      router.push({
        pathname: "/[workspace]/more/meeting-picker",
        params: { workspace: slug, kind, key, current: current ?? "" },
      });
  };
  return { choices, pick, set, slug, ws, user };
}
