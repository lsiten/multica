import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { memberRoleOf } from "@/lib/member-role";
import { memberListOptions } from "./members";

export function useWorkspaceAccess() {
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId ?? "");
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const members = useQuery(memberListOptions(ws));
  const role = members.isSuccess ? memberRoleOf(members.data, userId) : null;
  return {
    ws,
    slug,
    userId,
    role,
    member: !!role && role !== "guest",
    admin: role === "admin" || role === "owner",
    loading: members.isPending,
  };
}
