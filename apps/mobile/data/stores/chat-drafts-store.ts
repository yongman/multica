/**
 * Per-session chat drafts. In-memory only — drafts survive tab switches and
 * navigation, but are lost on app cold start. v1 doesn't persist (an
 * SecureStore-backed write on every keystroke would be wasteful; if user
 * feedback shows people lose work to backgrounding kills, persist via the
 * usual debounced flush pattern in v2).
 *
 * Direct conversations keep a stable scope across session creation. Project
 * conversations use projectChatScope.
 */
import { create } from "zustand";
import type { ChatPendingTask, Issue } from "@multica/core/types";
import type { ComposerAttachmentItem } from "@/components/issue/composer-attachment-row";
import { useMentionDraftStore, type MentionChipDraft } from "./mention-draft-store";

export const DRAFT_NEW_SESSION = "__new__";
let newDraftSequence = 0;

export type ChatIssue = Pick<Issue, "id" | "workspace_id" | "identifier">;

export interface ProjectSendIntent {
  content: string;
  attachmentIds: string[];
  explicitQueue: boolean;
}

interface ChatSubmission extends ProjectSendIntent {
  queue: boolean;
  submissionId: string;
  restored?: {
    scope: string;
    text?: string;
    attachments?: ComposerAttachmentItem[];
    mentions?: MentionChipDraft[];
  };
}

interface ChatDraftsState {
  attachments: Record<string, ComposerAttachmentItem[]>;
  setAttachments: (scope: string, items: ComposerAttachmentItem[]) => void;
  submissions: Record<string, ChatSubmission>;
  prepareSubmission: (scope: string, intent: ProjectSendIntent, task?: ChatPendingTask) => ChatSubmission;
  acceptSubmission: (scope: string, id: string) => void;
  drafts: Record<string, string>;
  setDraft: (sessionId: string, text: string) => void;
  directScopes: Record<string, string>;
  pendingIssues: Record<string, ChatIssue>;
  setPendingIssue: (sessionId: string, issue: ChatIssue) => void;
  rememberRestoredOpening: (scope: string) => void;
  clearPendingIssue: (sessionId: string, acceptedContent?: string) => void;
  nextNewScope: string;
  openDirectDraft: (owner: string, scope: string) => void;
  promoteNewDraft: (owner: string, sessionId: string) => void;
  discardDirectDrafts: (sessionId?: string) => void;
}

export const useChatDraftsStore = create<ChatDraftsState>((set, get) => ({
  drafts: {},
  attachments: {},
  setAttachments: (scope, items) => {
    const attachments = { ...get().attachments };
    if (items.length) attachments[scope] = items;
    else delete attachments[scope];
    set({ attachments });
  },
  submissions: {},
  // The accepted send itself can change can_supplement before a lost
  // receipt is retried. Match the user's action before deriving wire mode.
  prepareSubmission: (scope, intent, task) => {
    const { submissions } = get();
    const previous = submissions[scope];
    // After an explicit Queue, Send may be the only remaining button.
    const queueAvailable = !!task?.task_id && task.can_supplement !== false;
    if (previous?.content === intent.content &&
      (previous.explicitQueue === intent.explicitQueue || (previous.explicitQueue && !queueAvailable)) &&
      previous.attachmentIds.length === intent.attachmentIds.length &&
      previous.attachmentIds.every((id, index) => id === intent.attachmentIds[index])) {
      return previous;
    }
    const submission = {
      ...intent,
      attachmentIds: [...intent.attachmentIds],
      queue: intent.explicitQueue || (!!task?.task_id && task.can_supplement === false),
      submissionId: globalThis.expo?.uuidv4() ?? globalThis.crypto.randomUUID(),
    };
    set({ submissions: { ...submissions, [scope]: submission } });
    return submission;
  },
  acceptSubmission: (scope, id) => {
    const submissions = { ...get().submissions };
    if (submissions[scope]?.submissionId !== id) return;
    delete submissions[scope];
    set({ submissions });
  },
  setDraft: (sessionId, text) => {
    const current = get().drafts;
    // Skip the set when the value is identical — Zustand would still emit
    // a notification and trigger a re-render of every selector subscriber.
    if (current[sessionId] === text) return;
    if (text === "") {
      // Empty input == no draft; prune so we don't accumulate dead keys.
      if (!(sessionId in current)) return;
      const next = { ...current };
      delete next[sessionId];
      set({ drafts: next });
      return;
    }
    set({ drafts: { ...current, [sessionId]: text } });
  },
  directScopes: {},
  // A created session can outlive its composer, even if Back discarded
  // the draft before creation finished. Keep only the first-send context.
  pendingIssues: {},
  setPendingIssue: (sessionId, { id, workspace_id, identifier }) => {
    set({ pendingIssues: { ...get().pendingIssues, [sessionId]: { id, workspace_id, identifier } } });
  },
  rememberRestoredOpening: (scope) => {
    const { directScopes, pendingIssues, submissions, drafts, attachments } = get();
    const id = Object.keys(pendingIssues).find((id) => directScopes[id] === scope);
    if (!id || !submissions[id]) return;
    const restored = {
      scope,
      text: drafts[scope],
      attachments: attachments[scope],
      mentions: useMentionDraftStore.getState().scoped[scope],
    };
    set({ submissions: { ...submissions, [id]: { ...submissions[id], restored } } });
  },
  clearPendingIssue: (sessionId, acceptedContent) => {
    const { submissions, directScopes, drafts, attachments } = get();
    const submission = submissions[sessionId];
    const restored = submission?.restored;
    // A later refresh may confirm a send after the composer rolled back.
    // Clear only that rollback, never a draft edited in the meantime.
    if (restored && submission.content === acceptedContent) {
      const { scope } = restored;
      const mentions = useMentionDraftStore.getState();
      if (directScopes[sessionId] === scope && drafts[scope] === restored.text &&
        attachments[scope] === restored.attachments && mentions.scoped[scope] === restored.mentions) {
        get().setDraft(scope, "");
        get().setAttachments(scope, []);
        mentions.clear(scope);
      }
    }
    const pendingIssues = { ...get().pendingIssues };
    delete pendingIssues[sessionId];
    const remaining = { ...submissions };
    delete remaining[sessionId];
    set({ pendingIssues, submissions: remaining });
  },
  nextNewScope: DRAFT_NEW_SESSION,
  openDirectDraft: (owner, scope) => {
    const { directScopes, nextNewScope } = get();
    if (directScopes[owner]) return;
    set({
      directScopes: { ...directScopes, [owner]: scope },
      nextNewScope: scope === nextNewScope ? `${DRAFT_NEW_SESSION}:${++newDraftSequence}` : nextNewScope,
    });
  },
  promoteNewDraft: (owner, sessionId) => {
    // Transfer ownership, not individual fields. Pending uploads, the mention
    // picker and the composer's rollback all still hold this exact scope.
    const directScopes = { ...get().directScopes };
    if (!directScopes[owner]) return;
    directScopes[sessionId] = directScopes[owner];
    delete directScopes[owner];
    set({ directScopes });
  },
  discardDirectDrafts: (sessionId) => {
    // Switching workspaces drops drafts, but the session still exists.
    // A specific deletion (including an empty session) removes its link.
    if (sessionId && get().pendingIssues[sessionId]) get().clearPendingIssue(sessionId);
    const { directScopes, drafts, attachments } = get();
    const next = {
      directScopes: { ...directScopes },
      drafts: { ...drafts },
      attachments: { ...attachments },
    };
    for (const owner of sessionId ? [sessionId] : Object.keys(directScopes)) {
      const scope = directScopes[owner];
      if (!scope) continue;
      delete next.directScopes[owner];
      delete next.drafts[scope];
      delete next.attachments[scope];
      useMentionDraftStore.getState().clear(scope);
    }
    set(next);
  },
}));
