/**
 * Cross-route draft store for the comment composer's @mention chips.
 *
 * The mention picker route (`app/(app)/[workspace]/mention-picker.tsx`)
 * lives in its own formSheet and cannot share callbacks with the composer
 * that opened it. Same pattern as how label / assignee pickers
 * communicate with their issue-detail screen — except those write straight
 * to a mutation (durable state), while this store holds purely client-side
 * draft state until the composer either sends or unmounts.
 *
 * Project conversations may open above a still-mounted chat or comment.
 * Give them independent slots shared only with their own picker route.
 *
 * Lifecycle: composer's `useEffect` cleanup calls `clear()` so navigating
 * to another issue starts with an empty mention array. Send success also
 * clears.
 */
import { create } from "zustand";

export type MentionTargetType = "member" | "agent" | "squad" | "all" | "issue";

export interface MentionChipDraft {
  type: MentionTargetType;
  /** UUID for member / agent / squad / issue; literal "all" for @all. */
  id: string;
  /** Display name without leading `@`. For type "issue" this stores the
   *  human identifier (e.g. "MUL-123"). */
  name: string;
}

function sameMention(
  a: MentionChipDraft,
  b: { type: MentionTargetType; id: string },
) {
  return a.type === b.type && a.id === b.id;
}

interface State {
  mentions: MentionChipDraft[];
  scoped: Record<string, MentionChipDraft[]>;
  toggle: (mention: MentionChipDraft, scope?: string) => void;
  remove: (type: MentionTargetType, id: string, scope?: string) => void;
  clear: (scope?: string) => void;
}

const empty: MentionChipDraft[] = [];
export function mentionsFor(state: State, scope?: string) {
  return scope ? state.scoped[scope] ?? empty : state.mentions;
}

function replaceMentions(state: State, scope: string | undefined, mentions: MentionChipDraft[]) {
  if (!scope) return { mentions };
  const scoped = { ...state.scoped };
  if (mentions.length) scoped[scope] = mentions;
  else delete scoped[scope];
  return { scoped };
}

export const useMentionDraftStore = create<State>((set) => ({
  mentions: [],
  scoped: {},
  toggle: (mention, scope) => set((state) => {
    const current = mentionsFor(state, scope);
    const included = current.some((item) => sameMention(item, mention));
    const next = included ? current.filter((item) => !sameMention(item, mention)) : [...current, mention];
    return replaceMentions(state, scope, next);
  }),
  remove: (type, id, scope) => set((state) => replaceMentions(
    state, scope, mentionsFor(state, scope).filter((item) => !sameMention(item, { type, id })),
  )),
  clear: (scope) => set((state) => replaceMentions(state, scope, [])),
}));
