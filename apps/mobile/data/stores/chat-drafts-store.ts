/**
 * Per-session chat drafts. In-memory only — drafts survive tab switches and
 * navigation, but are lost on app cold start. v1 doesn't persist (an
 * SecureStore-backed write on every keystroke would be wasteful; if user
 * feedback shows people lose work to backgrounding kills, persist via the
 * usual debounced flush pattern in v2).
 *
 * Key conventions:
 *   - Real session id (UUID) for any existing session
 *   - DRAFT_NEW_SESSION sentinel for the not-yet-created new-chat input
 *   - projectChatScope for a private project conversation
 */
import { create } from "zustand";
import type { ChatPendingTask } from "@multica/core/types";
import type { ComposerAttachmentItem } from "@/components/issue/composer-attachment-row";

export const DRAFT_NEW_SESSION = "__new__";

export interface ProjectSendIntent {
  content: string;
  attachmentIds: string[];
  explicitQueue: boolean;
}

interface ProjectSubmission extends ProjectSendIntent {
  queue: boolean;
  submissionId: string;
}

interface ChatDraftsState {
  attachments: Record<string, ComposerAttachmentItem[]>;
  setAttachments: (scope: string, items: ComposerAttachmentItem[]) => void;
  submissions: Record<string, ProjectSubmission>;
  prepareSubmission: (scope: string, intent: ProjectSendIntent, task?: ChatPendingTask) => ProjectSubmission;
  acceptSubmission: (scope: string, id: string) => void;
  drafts: Record<string, string>;
  setDraft: (sessionId: string, text: string) => void;
  clearDraft: (sessionId: string) => void;
  /** Move the `__new__` draft onto a freshly-created session id without
   *  the user seeing an empty input on the first frame after send. */
  promoteNewDraft: (newSessionId: string) => void;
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
      submissionId: globalThis.expo.uuidv4(),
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
  clearDraft: (sessionId) => {
    const current = get().drafts;
    if (!(sessionId in current)) return;
    const next = { ...current };
    delete next[sessionId];
    set({ drafts: next });
  },
  promoteNewDraft: (newSessionId) => {
    const current = get().drafts;
    const pending = current[DRAFT_NEW_SESSION];
    if (!pending) return;
    const next = { ...current, [newSessionId]: pending };
    delete next[DRAFT_NEW_SESSION];
    set({ drafts: next });
  },
}));
