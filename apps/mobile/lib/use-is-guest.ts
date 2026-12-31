import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/data/auth-store";
import { memberListOptions } from "@/data/queries/members";
import { useWorkspaceStore } from "@/data/workspace-store";
import { isGuestRole, memberRoleOf } from "@/lib/member-role";

export function useCurrentMemberRole({ requireResolved = false } = {}) {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const { data: members, isError } = useQuery(memberListOptions(wsId));
  if (requireResolved && isError) return null;
  return memberRoleOf(members, userId, requireResolved);
}

/** Whether the current user is a guest of the current workspace (MUL-9420). */
export function useIsGuest(): boolean {
  return isGuestRole(useCurrentMemberRole());
}
