/**
 * Inline issue-comment composer — thin wrapper around the shared
 * `<MessageComposer>` with comment-specific wiring:
 *
 *   - `onSubmit` → `useCreateComment(issueId).mutateAsync`
 *   - Reply target sourced from `useReplyTargetStore` (set by the
 *     comment long-press action sheet)
 *   - Mention picker path → `/[workspace]/mention-picker?mode=comment`
 *   - Upload context binds attachments to this issue
 *
 * All UI / state / chip plumbing lives in `MessageComposer`. The chat
 * composer (`components/chat/chat-composer.tsx`) uses the same component
 * with chat-mode props.
 */
import { Platform } from "react-native";
import { useCallback } from "react";
import { useCreateComment } from "@/data/mutations/issues";
import { useReplyTargetStore } from "@/data/stores/reply-target-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { MessageComposer, type ComposerLayout } from "@/components/composer/message-composer";
import { useT } from "@/lib/i18n";

export function InlineCommentComposer({ issueId, layout }: { issueId: string; layout: ComposerLayout }) {
  const createComment = useCreateComment(issueId);
  const { t } = useT("issues");
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  // Each selection/clear produces a new snapshot, even if the user
  // eventually returns to the same comment while a request is pending.
  const selection = useReplyTargetStore();
  const { target: replyTarget, clear: clearReplyTarget } = selection;

  const onSubmit = useCallback(
    async ({
      content,
      attachmentIds,
    }: {
      content: string;
      attachmentIds: string[];
    }) => {
      // Rejections propagate to MessageComposer to restore the draft.
      await createComment.mutateAsync({
        content,
        parentId: replyTarget?.commentId,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
      });
    },
    [createComment, replyTarget],
  );

  return (
    <MessageComposer
      manageKeyboard={Platform.OS !== "android"}
      layout={layout}
      onSubmit={onSubmit}
      mentionPickerPath={{
        pathname: "/[workspace]/mention-picker",
        params: { workspace: wsSlug ?? "", mode: "comment" },
      }}
      uploadContext={{ issueId }}
      placeholder={t("comments.composer_placeholder")}
      pillLabel={t("comments.composer_pill")}
      pillIcon="chatbubble-ellipses-outline"
      replyTarget={replyTarget}
      isReplyCurrent={() => useReplyTargetStore.getState() === selection}
      onClearReplyTarget={clearReplyTarget}
      expandTrigger={replyTarget}
    />
  );
}
