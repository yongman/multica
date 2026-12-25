import { issueWebUrl } from "@/lib/issue-web-url";
/**
 * Native long-press actions for a comment bubble, with a pressed highlight
 * while the sheet is visible. Reply targets the inline composer.
 *
 * Present nested reaction sheets from the outer sheet's completion callback;
 * iOS cannot present the next ActionSheet while the first is dismissing.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Alert, Platform } from "react-native";
import { useActionSheet } from "@/lib/use-action-sheet";
import { router, useNavigation } from "expo-router";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Reaction, TimelineEntry } from "@multica/core/types";
import { isDeletedComment } from "@multica/core/issues/comment-deletion";
import { commentSupplementReceipts, isSupplementInFlight } from "@multica/core/issues/run-steering";
import { ApiError } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useCommentSelectStore } from "@/data/comment-select-store";
import { useReplyTargetStore } from "@/data/stores/reply-target-store";
import { useActorLookup } from "@/data/use-actor-name";
import {
  commentDeleteKeepsReplies,
  useDeleteComment,
  useResolveComment,
  useToggleCommentReaction,
} from "@/data/mutations/issues";
import { appConfigOptions } from "@/data/queries/billing";
import { issueKeys } from "@/data/queries/issue-keys";
import { memberListOptions } from "@/data/queries/members";
import { memberRoleOf } from "@/lib/member-role";
import { QUICK_EMOJIS } from "@/lib/quick-emojis";
import { i18n, useT } from "@/lib/i18n";

const QUICK_ROW_SIZE = 5;

function excerpt(text: string) {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > 100 ? `${line.slice(0, 100)}…` : line;
}

export function useCommentLongPress(
  entry: TimelineEntry,
  issueId: string,
  issueIdentifier: string | undefined,
): { onLongPress: () => void; isPressed: boolean } {
  const [isPressed, setIsPressed] = useState(false);
  const { showActionSheetWithOptions } = useActionSheet();
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const userId = useAuthStore((s) => s.user?.id);
  const toggleReaction = useToggleCommentReaction(issueId);
  const resolveComment = useResolveComment(issueId);
  const { getName } = useActorLookup();
  const { t } = useT("issues");
  const getDeleteAction = useCommentDeleteAction(entry, issueId, userId);

  const onLongPress = useCallback(() => {
    const deleteAction = getDeleteAction();
    const isRoot = !entry.parent_id;
    const resolved = !!entry.resolved_at;
    const hasContent = !!entry.content;
    const commentLink = wsSlug && issueIdentifier ? issueWebUrl(wsSlug, issueIdentifier, entry.id) : null;
    const canCopyLink = !!commentLink;
    const reactions = (entry.reactions ?? []) as Reaction[];

    Haptics.selectionAsync().catch(() => {});
    setIsPressed(true);

    type Action =
      | { kind: "reply" }
      | { kind: "react" }
      | { kind: "copy" }
      | { kind: "select" }
      | { kind: "copyLink" }
      | { kind: "resolve" }
      | { kind: "delete" }
      | { kind: "cancel" };

    const options: string[] = [];
    const actions: Action[] = [];
    const push = (label: string, action: Action) => {
      options.push(label);
      actions.push(action);
    };

    push(t("comments.reply"), { kind: "reply" });
    push(t("comments.react"), { kind: "react" });
    if (hasContent) {
      push(t("comments.copy"), { kind: "copy" });
      push(t("comments.select_text"), { kind: "select" });
    }
    if (canCopyLink) push(t("menu.copy_link"), { kind: "copyLink" });
    if (isRoot) {
      push(resolved ? t("comments.unresolve") : t("comments.resolve"), {
        kind: "resolve",
      });
    }
    if (deleteAction) {
      push(t("common:actions.delete"), { kind: "delete" });
    }
    push(t("common:actions.cancel"), { kind: "cancel" });

    const cancelButtonIndex = options.length - 1;
    const destructiveButtonIndex = actions.findIndex((a) => a.kind === "delete");

    showActionSheetWithOptions(
      {
        options,
        cancelButtonIndex,
        ...(destructiveButtonIndex >= 0 ? { destructiveButtonIndex } : {}),
      },
      (i) => {
        setIsPressed(false);
        const action = actions[i];
        if (!action || action.kind === "cancel") return;

        switch (action.kind) {
          case "reply": {
            // Set the reply target — the InlineCommentComposer subscribes
            // to this store, auto-expands, and threads the next submit
            // under entry.id via useCreateComment's `parentId`.
            const actorName =
              entry.actor_name ||
              getName(
                entry.actor_type as "member" | "agent" | null | undefined,
                entry.actor_id,
              );
            useReplyTargetStore.getState().setTarget({
              commentId: entry.id,
              actorName: actorName || t("comments.fallback_actor"),
              preview: entry.content ?? "",
            });
            return;
          }
          case "react":
            // Present the nested React sheet from inside this completion
            // callback — see file header for why.
            presentReactSheet({
              showActionSheetWithOptions,
              entry,
              reactions,
              userId,
              wsSlug,
              issueId,
              toggle: (emoji, existing) =>
                toggleReaction.mutate({
                  commentId: entry.id,
                  emoji,
                  existing,
                }),
            });
            return;
          case "copy":
            if (entry.content) {
              Clipboard.setStringAsync(entry.content);
              Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Success,
              ).catch(() => {});
            }
            return;
          case "select":
            if (Platform.OS === "android" && wsSlug) {
              router.push({
                pathname: "/[workspace]/issue/[id]/comment/[commentId]/select-text",
                params: { workspace: wsSlug, id: issueId, commentId: entry.id },
              });
            } else {
              useCommentSelectStore.getState().setSelecting(entry.id);
            }
            return;
          case "copyLink": {
            if (!commentLink) return;
            Clipboard.setStringAsync(commentLink);
            Haptics.notificationAsync(
              Haptics.NotificationFeedbackType.Success,
            ).catch(() => {});
            return;
          }
          case "resolve":
            resolveComment.mutate({
              commentId: entry.id,
              resolved: !entry.resolved_at,
            });
            return;
          case "delete":
            deleteAction?.(entry.actor_name || getName(
              entry.actor_type as "member" | "agent", entry.actor_id,
            ) || t("comments.fallback_actor"));
            return;
        }
      },
    );
  }, [
    entry,
    issueId,
    issueIdentifier,
    userId,
    wsSlug,
    toggleReaction,
    getDeleteAction,
    resolveComment,
    getName,
    t,
    showActionSheetWithOptions,
  ]);

  return { onLongPress, isPressed };
}

function useCommentDeleteAction(entry: TimelineEntry, issueId: string, userId?: string) {
  const navigation = useNavigation();
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const deletion = useDeleteComment(issueId, entry.id);
  const { data: keepReplies } = useQuery({
    ...appConfigOptions(),
    select: commentDeleteKeepsReplies,
  });
  const { t } = useT("issues");
  const activeRow = useRef<{ issueId: string; commentId: string } | null>(null);
  useLayoutEffect(() => {
    activeRow.current = { issueId, commentId: entry.id };
    return () => { activeRow.current = null; };
  }, [issueId, entry.id]);

  // Read the role at menu open and again on confirmation. The member list is
  // already observed by useActorLookup, including on guest-visible issues.
  function canDelete(comment: TimelineEntry) {
    if (!userId || !comment.id || comment.type !== "comment" || isDeletedComment(comment)) return false;
    if (comment.id.startsWith("optimistic-")) return false;
    if (commentSupplementReceipts(comment).some(isSupplementInFlight)) return false;
    if (comment.actor_type === "member" && comment.actor_id === userId) return true;
    const role = memberRoleOf(qc.getQueryData(memberListOptions(wsId).queryKey), userId);
    return role === "owner" || role === "admin";
  }

  return function getDeleteAction() {
    if (!wsId || keepReplies === undefined || !canDelete(entry) || deletion.isDeleting()) return;
    const target = { wsId, issueId, commentId: entry.id, keepReplies };
    const epoch = currentSessionEpoch();
    const stillHere = () => !sessionEpochChanged(epoch) && navigation.isFocused() &&
      useWorkspaceStore.getState().currentWorkspaceId === wsId;

    const failed = (message: string) => Alert.alert(t("comments.delete_failed_title"), message);

    async function confirm() {
      if (deletion.isDeleting()) return;
      const row = activeRow.current;
      if (!stillHere() || row?.issueId !== issueId || row.commentId !== target.commentId) {
        return failed(t("comments.delete_changed"));
      }
      const timeline = qc.getQueryData<TimelineEntry[]>(issueKeys.timeline(target.wsId, issueId));
      const current = timeline?.find((item) => item.id === target.commentId);
      if (!current || isDeletedComment(current)) return failed(t("comments.delete_missing"));
      const config = qc.getQueryData(appConfigOptions().queryKey);
      if (!canDelete(current) || current.content !== entry.content ||
          !config || commentDeleteKeepsReplies(config) !== target.keepReplies) {
        return failed(t("comments.delete_changed"));
      }
      if (!onlineManager.isOnline()) return failed(t("comments.delete_offline"));
      try {
        await deletion.mutateAsync(target);
      } catch (error) {
        if (!stillHere()) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 401) return; // The API client redirects to sign-in.
        if (status === 403) return failed(t("comments.delete_denied"));
        if (status === 404) return failed(t("comments.delete_missing"));
        if (status === 409) return failed(t("comments.delete_delivering"));
        failed(t("comments.delete_failed"));
      }
    }

    return (author: string) => {
      if (!stillHere() || deletion.isDeleting()) return;
      const preview = entry.content?.trim() || entry.attachments?.[0]?.filename || entry.id;
      const consequence = keepReplies
        ? t("comments.delete_keep_replies")
        : t("comments.delete_with_replies");
      Alert.alert(t("comments.delete_title"), `${excerpt(author)}\n${excerpt(preview)}\n\n${consequence}`, [
        { text: t("common:actions.cancel"), style: "cancel" },
        { text: t("common:actions.delete"), style: "destructive", onPress: confirm },
      ]);
    };
  };
}

function presentReactSheet(args: {
  showActionSheetWithOptions: ReturnType<typeof useActionSheet>["showActionSheetWithOptions"];
  entry: TimelineEntry;
  reactions: Reaction[];
  userId: string | undefined;
  wsSlug: string | null;
  issueId: string;
  toggle: (emoji: string, existing: Reaction | undefined) => void;
}) {
  const { entry, reactions, userId, wsSlug, issueId, toggle, showActionSheetWithOptions } = args;
  const emojis = QUICK_EMOJIS.slice(0, QUICK_ROW_SIZE);
  const t = i18n.t.bind(i18n);
  const options = [
    ...emojis,
    t("issues:comments.more_reactions"),
    t("common:actions.cancel"),
  ];
  const cancelButtonIndex = options.length - 1;

  showActionSheetWithOptions(
    { options, cancelButtonIndex },
    (i) => {
      if (i === cancelButtonIndex) return;
      if (i === emojis.length) {
        if (!wsSlug) return;
        router.push({
          pathname:
            "/[workspace]/issue/[id]/comment/[commentId]/emoji-picker",
          params: {
            workspace: wsSlug,
            id: issueId,
            commentId: entry.id,
          },
        });
        return;
      }
      const emoji = emojis[i];
      if (!emoji) return;
      const existing = reactions.find(
        (r) =>
          r.emoji === emoji &&
          r.actor_type === "member" &&
          r.actor_id === userId,
      );
      toggle(emoji, existing);
    },
  );
}
