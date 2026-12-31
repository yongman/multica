import { issueWebUrl } from "@/lib/issue-web-url";
/**
 * Issue detail screen.
 *
 * On Android the timeline and composer share the space above the IME.
 *
 * Header note: the parent _layout.tsx already declares the `issue/[id]`
 * Stack.Screen with title "Issue". We override that here once the data
 * lands so the navigation bar shows `MUL-123` (Linear-style).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  Platform,
  View,
} from "react-native";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "@/components/ui/keyboard-avoiding-view";
import { useChatLayout } from "@/lib/use-chat-layout";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import type { Issue } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { ActorAvatarProvider } from "@/components/ui/actor-avatar";
import { IconButton } from "@/components/ui/icon-button";
import { TimelineList, type TimelineHandle } from "@/components/issue/timeline-list";
import { useIssueChatAction } from "@/components/issue/use-issue-chat-action";
import { AgentHeaderBadge } from "@/components/issue/agent-header-badge";
import { InlineCommentComposer } from "@/components/issue/inline-comment-composer";
import {
  issueDetailOptions,
  issueKeys,
  issueTimelineOptions,
} from "@/data/queries/issues";
import { api, ApiError } from "@/data/api";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { refreshInboxList, refreshInboxUnreadSummary } from "@/data/realtime/inbox-ws-updaters";
import { issueUpdateKey, useDeleteIssue, useUpdateIssue } from "@/data/mutations/issues";
import { pinListOptions } from "@/data/queries/pins";
import { useCreatePin, useDeletePin } from "@/data/mutations/pins";
import { useAuthStore } from "@/data/auth-store";
import { useIssueRealtime } from "@/data/realtime/use-issue-realtime";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useViewedIssuesStore } from "@/data/viewed-issues-store";
import { useCommentSelectStore } from "@/data/comment-select-store";
import { useReplyTargetStore } from "@/data/stores/reply-target-store";
import { useT } from "@/lib/i18n";
import { useActionSheet } from "@/lib/use-action-sheet";
import { useIsGuest } from "@/lib/use-is-guest";
import { isOpenIssueCategory, issueStatusCategory } from "@/lib/issue-status";
import { useIssueStatuses } from "@/lib/use-issue-statuses";

export default function IssueDetail() {
  const { showActionSheetWithOptions } = useActionSheet();
  // `highlight` + `h` come from inbox deep-link (apps/mobile/app/(app)/
  // [workspace]/(tabs)/inbox.tsx). `highlight` is the target comment id;
  // `h` is a per-tap nonce so re-tapping the same row re-fires the
  // scroll-and-flash effect.
  const { id, workspace: wsSlug, highlight, h } = useLocalSearchParams<{
    id: string;
    workspace: string;
    highlight?: string;
    h?: string;
  }>();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const qc = useQueryClient();

  const detail = useQuery(issueDetailOptions(wsId, id));
  const timeline = useQuery(issueTimelineOptions(wsId, id));
  const headerHeight = useHeaderHeight();
  const insets = useSafeAreaInsets();
  const { layout, contentRef, measureContent, keyboardStyle, measureHeader } = useChatLayout(id, headerHeight);
  const android = Platform.OS === "android";
  const timelineRef = useRef<TimelineHandle>(null);
  const openedID = detail.data?.id;
  const readOpening = useRef<string | null>(null);
  useFocusEffect(useCallback(() => {
    if (!wsId || !openedID || openedID !== id) return;
    const opening = `${wsId}|${openedID}|${h ?? ""}`;
    if (readOpening.current === opening) return;
    readOpening.current = opening;
    const at = currentSessionEpoch();
    // Navigation resolution and receiving a push never read anything. Only a
    // focused, successfully loaded issue acknowledges the entire inbox group.
    void api.markIssueInboxRead(openedID).then(() => {
      if (sessionEpochChanged(at)) return;
      void refreshInboxList(qc, wsId);
      void refreshInboxUnreadSummary(qc);
    }).catch(() => { /* Retry on the next opening. */ });
    return () => { readOpening.current = null; };
  }, [wsId, openedID, id, h, qc]));

  // Subscribe to per-issue WS events: status/priority/assignee/label
  // changes, comments, activity, reactions, agent task progress.
  // Mounted with `id` — cleans up automatically on navigate-away.
  // If another client deletes the issue we're viewing, pop back so the
  // user isn't stranded on a 404 detail page.
  const onDeleted = useCallback(() => router.back(), []);
  useIssueRealtime(id, onDeleted);

  // Track viewed issues so the chat composer's `@` suggestion bar can
  // surface "Recent" — the user just looked at MUL-123, likely wants to
  // ask the agent about it next. Workspace-scoped + in-memory; see
  // data/viewed-issues-store.ts.
  useEffect(() => {
    if (wsId && id) {
      useViewedIssuesStore.getState().push(wsId, id);
    }
  }, [wsId, id]);

  // Screen-scoped composer state — clear on unmount so re-entering the
  // issue starts from a clean slate (no stale text-selection comment id,
  // no stale "Replying to X" target). Both stores are singletons used by
  // the long-press action sheet.
  useEffect(() => {
    return () => {
      useCommentSelectStore.getState().clear();
      useReplyTargetStore.getState().clear();
    };
  }, [id, wsId]);

  const refetchDetail = detail.refetch;
  const onRefresh = useCallback(async () => {
    await Promise.all([
      refetchDetail(),
      qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, id) }),
      qc.invalidateQueries({ queryKey: issueKeys.children(wsId, id) }),
    ]);
  }, [refetchDetail, qc, wsId, id]);

  const issue = detail.data;
  const deleteIssue = useDeleteIssue();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const { data: pins } = useQuery(pinListOptions(wsId, userId));
  const isPinned =
    !!issue &&
    !!pins?.some((p) => p.item_type === "issue" && p.item_id === issue.id);
  const createPin = useCreatePin();
  const deletePin = useDeletePin();
  const { t } = useT("issues");
  // A guest (MUL-9420) reads and comments: no editing, deleting, or agent runs.
  const guest = useIsGuest();
  const openChat = useIssueChatAction(issue);

  // Keep property edits on the IssueHeaderCard chips in the timeline.
  const onPressMore = useCallback(() => {
    if (!issue || !wsSlug) return;
    const issueLink = issueWebUrl(wsSlug, issue.identifier);
    const actions = ["cancel", "pin"];
    if (isPinned) actions[1] = "unpin";
    if (openChat) actions.push("chat");
    if (!guest) actions.push("edit");
    if (issueLink) actions.push("copy_link");
    if (issueLink) actions.push("open_web");
    if (!guest) actions.push("delete");
    const labels: Record<string, string> = {
      cancel: t("common:actions.cancel"),
      pin: t("menu.pin"),
      unpin: t("menu.unpin"),
      chat: t("menu.chat"),
      edit: t("menu.edit_details"),
      copy_link: t("menu.copy_link"),
      open_web: t("menu.open_web"),
      delete: t("menu.delete_issue"),
    };
    const options = actions.map((action) => labels[action]);
    const destructiveIndex = actions.indexOf("delete");
    showActionSheetWithOptions(
      {
        options,
        cancelButtonIndex: 0,
        ...(destructiveIndex >= 0 ? { destructiveButtonIndex: destructiveIndex } : {}),
        title: issue.identifier,
      },
      (i) => {
        const action = actions[i];
        if (action === "pin") {
          createPin.mutate({ item_type: "issue", item_id: issue.id });
        } else if (action === "unpin") {
          deletePin.mutate({ itemType: "issue", itemId: issue.id });
        } else if (action === "chat") {
          openChat?.();
        } else if (action === "edit") {
          if (wsSlug) router.push(`/${wsSlug}/issue/${issue.id}/edit`);
        } else if (action === "copy_link" && issueLink) {
          Clipboard.setStringAsync(issueLink);
        } else if (action === "open_web" && issueLink) {
          Linking.openURL(issueLink);
        } else if (action === "delete") {
          confirmDelete(issue, t, () =>
            deleteIssue.mutate(issue.id, {
              onSuccess: () => router.back(),
              onError: (error) => Alert.alert(
                t("delete.failed_title"),
                error instanceof ApiError && error.status === 403
                  ? t("delete.permission_denied")
                  : t("delete.failed"),
              ),
            }),
          );
        }
      },
    );
  }, [issue, wsSlug, deleteIssue, isPinned, createPin, deletePin, guest, openChat, t, showActionSheetWithOptions]);

  // Mutation results change identity on each render. Keep the native toolbar
  // stable while its menu uses the latest committed issue and permissions.
  const moreAction = useRef(onPressMore);
  useLayoutEffect(() => { moreAction.current = onPressMore; }, [onPressMore]);
  const identifier = issue?.identifier;
  const hasIssue = !!issue;
  const status = issue?.id === id && issue.workspace_id === wsId ? issue.status : undefined;
  const category = issue?.status_category;
  const screenOptions = useMemo(() => ({
    title: identifier ?? t("navigation:routes.issue"),
    headerBackTitle: t("common:actions.back"),
    headerRight: hasIssue
      ? () => (
          <View className="flex-row items-center gap-2">
            {/* Ambient agent-working badge — renders null when no
             *  active tasks, so it doesn't crowd the header in the
             *  common case. See agent-header-badge.tsx. */}
            {!guest && <AgentHeaderBadge issueId={id} />}
            {Platform.OS === "android" && (
              <View className="flex-row">
                <IconButton
                  name="arrow-up"
                  className="size-11"
                  accessibilityLabel={t("detail.jump_top")}
                  onPress={() => timelineRef.current?.jumpToTop()}
                />
                <IconButton
                  name="arrow-down"
                  className="size-11"
                  accessibilityLabel={t("detail.jump_bottom")}
                  onPress={() => timelineRef.current?.jumpToBottom()}
                />
                {!guest && wsId && status && (
                  <AndroidIssueDoneButton
                    key={`${wsId}:${id}`}
                    wsId={wsId}
                    issueId={id}
                    status={status}
                    category={category}
                  />
                )}
              </View>
            )}
            <IconButton
              name="ellipsis-horizontal"
              onPress={() => moreAction.current()}
              accessibilityLabel={t("menu.issue_actions")}
            />
          </View>
        )
      : undefined,
  }), [identifier, hasIssue, id, guest, wsId, status, category, t]);

  const content = issue && (
    <View ref={contentRef} className="flex-1" onLayout={android ? measureContent : undefined}>
      <View className="flex-1" style={android ? { minHeight: layout.historyHeight, overflow: "hidden" } : undefined}>
        <ActorAvatarProvider key={`${wsId}:${issue.id}`}>
          <TimelineList
            ref={timelineRef}
            layout={layout.composer}
            issue={issue}
            entries={timeline.data}
            timelineLoading={timeline.isLoading}
            refreshing={detail.isRefetching || timeline.isRefetching}
            onRefresh={onRefresh}
            highlightCommentId={highlight}
            highlightNonce={h}
          />
        </ActorAvatarProvider>
      </View>
      <InlineCommentComposer issueId={id} layout={layout.composer} />
    </View>
  );

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen options={screenOptions} />
      {detail.isLoading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator />
        </View>
      ) : detail.error || !issue ? (
        <View className="flex-1 items-center justify-center px-6 gap-3">
          <Text className="text-sm text-destructive text-center">
            {t("errors.load_failed", {
              message:
                detail.error instanceof Error
                  ? detail.error.message
                  : "not found",
            })}
          </Text>
          <Button variant="outline" onPress={() => detail.refetch()}>
            <Text>{t("common:actions.retry")}</Text>
          </Button>
        </View>
      ) : android ? (
        <View className="flex-1" style={{ paddingBottom: insets.bottom }}>
          <KeyboardAvoidingView className="flex-1" style={keyboardStyle} onLayout={measureHeader} keyboardVerticalOffset={headerHeight}>
            {content}
          </KeyboardAvoidingView>
        </View>
      ) : content}
    </View>
  );
}

function AndroidIssueDoneButton({ wsId, issueId, status, category }: {
  wsId: string;
  issueId: string;
  status: Issue["status"];
  category: Issue["status_category"];
}) {
  const { t } = useT("issues");
  const catalog = useIssueStatuses();
  const update = useUpdateIssue(issueId, { requireOpen: true });
  const qc = useQueryClient();
  const mutationKey = issueUpdateKey(wsId, issueId);
  const busy = useIsMutating({ mutationKey }) > 0;
  const current = issueStatusCategory({ status, status_category: category ?? catalog.entryOf(status)?.category });
  const disabled = busy || !isOpenIssueCategory(current);
  const focus = useRef<symbol | null>(null);
  useFocusEffect(useCallback(() => {
    focus.current = Symbol();
    return () => { focus.current = null; };
  }, []));

  async function complete() {
    const opening = focus.current;
    const epoch = currentSessionEpoch();
    const isCurrent = () => opening && opening === focus.current && !sessionEpochChanged(epoch) &&
      useWorkspaceStore.getState().currentWorkspaceId === wsId;
    // A second tap can arrive before React renders the pending state.
    if (disabled || !isCurrent() || qc.isMutating({ mutationKey })) return;
    try {
      // Every project workflow includes the built-in done key.
      await update.mutateAsync({ status: "done" });
    } catch (error) {
      if (!isCurrent()) return;
      Alert.alert(t("form.save_failed"), error instanceof Error ? error.message : t("common:states.error"));
    }
  }

  return (
    <IconButton
      name={busy ? "hourglass-outline" : "checkmark"}
      className="size-11"
      accessibilityLabel={t("common:actions.done")}
      accessibilityState={{ busy, disabled }}
      disabled={disabled}
      onPress={complete}
    />
  );
}

function confirmDelete(
  issue: Issue,
  t: (key: string, options?: Record<string, unknown>) => string,
  onConfirm: () => void,
) {
  Alert.alert(
    t("delete.title"),
    t("delete.message", { identifier: issue.identifier }),
    [
      { text: t("common:actions.cancel"), style: "cancel" },
      { text: t("common:actions.delete"), style: "destructive", onPress: onConfirm },
    ],
  );
}
