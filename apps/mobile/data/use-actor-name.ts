import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspaceStore } from "@/data/workspace-store";
import { memberListOptions } from "@/data/queries/members";
import { agentListOptions } from "@/data/queries/agents";
import { squadListOptions } from "@/data/queries/squads";

type Actor = { name?: string | null; avatar_url?: string | null };
type ActorType = "member" | "agent" | "squad";

// Query data is immutable and shared by all observers. Index each list once,
// and release its index with the query result on refresh or workspace change.
function actorIndex<T extends Actor>(id: (actor: T) => string) {
  const indexes = new WeakMap<T[], Map<string, Actor>>();
  return (actors: T[]) => {
    let index = indexes.get(actors);
    if (!index) {
      index = new Map(actors.map((actor) => [id(actor), actor]));
      indexes.set(actors, index);
    }
    return index;
  };
}

const indexMembers = actorIndex((member: Actor & { user_id: string }) => member.user_id);
const indexActors = actorIndex((actor: Actor & { id: string }) => actor.id);
const unknownNames = { member: "Unknown", agent: "Unknown Agent", squad: "Squad" };

/**
 * Resolve actor (member / agent / squad) name + avatar URL from the
 * workspace lists. Mirrors packages/core/workspace/hooks.ts useActorName.
 *
 * Returns synchronous lookup helpers — they read whatever is in the TQ
 * cache. If the lists haven't loaded yet, lookups return null/initials
 * fallback; the row will re-render once data arrives.
 */
export function useActorLookup() {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { data: members } = useQuery({ ...memberListOptions(wsId), select: indexMembers });
  const { data: agents } = useQuery({ ...agentListOptions(wsId), select: indexActors });
  const { data: squads } = useQuery({ ...squadListOptions(wsId), select: indexActors });

  return useMemo(() => {
    const directory = { member: members, agent: agents, squad: squads };
    return {
      getName(type: ActorType | null | undefined, id: string | null | undefined): string {
        if (!type || !id) return "System";
        return directory[type]?.get(id)?.name ?? unknownNames[type] ?? "System";
      },
      getAvatarUrl(type: ActorType | null | undefined, id: string | null | undefined): string | null {
        if (!type || !id) return null;
        return directory[type]?.get(id)?.avatar_url ?? null;
      },
    };
  }, [members, agents, squads]);
}

export function getInitials(name: string): string {
  return name
    .split(" ")
    .map((w) => w[0])
    .filter(Boolean)
    .join("")
    .toUpperCase()
    .slice(0, 2);
}
