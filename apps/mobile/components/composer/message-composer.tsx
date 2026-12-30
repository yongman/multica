/**
 * Shared message composer used by both the issue-comment thread and the
 * chat tab. Two visual states:
 *
 *   collapsed → pill button (configurable label / icon). Minimal vertical
 *               footprint so the list above gets the full screen.
 *   expanded  → optional reply chip → chip row (@ + image + file) →
 *               plain TextInput → toolbar (`@ 📷 📎 ──── [➤ or Stop]`).
 *
 * Mentions / images / files all live in the chip row OUTSIDE the text
 * input. The input itself is a plain RN `<TextInput multiline>` — no
 * controlled selection, no inline overlays. On submit the composer
 * prepends mention markdown links to the typed text and attaches
 * `attachmentIds`. Server-side mention regex
 * (`server/internal/util/mention.go:16`) parses them as if they were
 * inline.
 *
 * Mention picker is a formSheet route, pushed via `mentionPickerPath`.
 * That route writes selections into `useMentionDraftStore`; this composer
 * reads from the same store.
 *
 * Why a shared component:
 *   - Comment and chat composers want byte-identical UI / interaction.
 *   - Chat-specific differences are slim: controlled draft text (parent
 *     owns the value for cross-session persistence), Stop button during
 *     agent execution. Both addressed via optional props.
 *
 * What this component does NOT own:
 *   - The submit action — `onSubmit` is the caller's escape hatch (it
 *     wires `useCreateComment` on the comment side, the chat send burst
 *     on the chat side).
 *   - Reply target lifecycle — comment passes in `replyTarget` +
 *     `onClearReplyTarget` from its store; chat doesn't.
 *   - Stop visual / animation — chat passes a `renderStop()` slot when
 *     `isSending` is true.
 *   - What a send during a run means — chat opts in with
 *     `allowSubmitWhileSending` and adds a `queueAction`; the composer only
 *     reports which action submitted.
 *
 * Cleanup: mention draft store cleared on unmount so navigating away
 * from comment-A's draft doesn't leak `@张三` into comment-B's composer.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Alert, Keyboard, Pressable, TextInput, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect, type Href } from "expo-router";
import * as Haptics from "expo-haptics";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import { attachmentDownloadPath } from "@multica/core/types/attachment-url";
import { api, MAX_FILE_SIZE } from "@/data/api";
import { useChatDraftsStore } from "@/data/stores/chat-drafts-store";
import { mentionsFor, useMentionDraftStore } from "@/data/stores/mention-draft-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useColorScheme } from "@/lib/use-color-scheme";
import { composerActions } from "@/lib/composer-actions";
import { stripMarkdown } from "@/lib/strip-markdown";
import { THEME } from "@/lib/theme";
import { continuousCorners } from "@/lib/radius";
import { Text } from "@/components/ui/text";
import { IconButton } from "@/components/ui/icon-button";
import {
  ComposerAttachmentRow,
  type ComposerAttachmentItem,
  type MentionChip,
} from "@/components/issue/composer-attachment-row";
import { useT } from "@/lib/i18n";
import { isStorageLimitReached } from "@/lib/upload-error";

export interface MessageComposerReplyTarget {
  actorName: string;
  preview: string;
}

export type ComposerLayout = "standard" | "compact" | "inline" | "singleRow";

interface Props {
  /** Submit callback. Composer awaits this; on rejection it restores text,
   *  attachments, and mentions so the user can retry without losing
   *  context. Resolved promise → text + chips cleared, composer collapses
   *  back to pill. */
  onSubmit: (args: {
    content: string;
    attachmentIds: string[];
    mentions: MentionChip[];
    /** True when submitted through `queueAction` instead of Send. */
    queue: boolean;
  }) => Promise<void>;

  /** Push target for the `@` button. The picker route reads /
   *  writes `useMentionDraftStore` directly. */
  mentionPickerPath: Href;
  /** Chat conversations share this scope with their controlled text draft. */
  mentionScope?: string;
  /** Direct chat owns its scope until session deletion or workspace change. */
  directChat?: boolean;

  /** Attachment upload context — forwarded to `api.uploadFile`. Comment
   *  passes `issueId`; chat omits both (uploads are session-scoped via
   *  the message id assigned by the server post-send). */
  uploadContext?: { issueId?: string; commentId?: string };
  /** Chat history exposes only the stored body to agents. */
  includeAttachmentMarkdown?: boolean;

  placeholder?: string;
  pillLabel?: string;
  pillIcon?: keyof typeof Ionicons.glyphMap;

  /** Optional controlled-text mode. When `value` + `onChangeText` are
   *  both provided, the parent owns the draft (chat: persists to its
   *  draft store across sessions). When omitted, composer manages its
   *  own internal text state (comment). */
  value?: string;
  onChangeText?: (next: string) => void;

  /** Optional reply chip (comment only). */
  replyTarget?: MessageComposerReplyTarget | null;
  onClearReplyTarget?: () => void;
  isReplyCurrent?: () => boolean;

  /** A new reply selection or starter press expands and focuses the editor.
   *  Keep the selection object stable until the next explicit action. */
  expandTrigger?: string | MessageComposerReplyTarget | null;

  /** When `isSending` is true AND `renderStop` is provided, the trailing
   *  send button is replaced by whatever `renderStop` returns. Chat uses
   *  this to show a Stop affordance while the agent is running. */
  isSending?: boolean;
  renderStop?: () => ReactNode;
  /** While `isSending`, still accept typed content. Send takes the action
   *  slot whenever there is content to send; Stop stays reachable for an
   *  empty composer or an upload in flight (same slot rule as web chat). */
  allowSubmitWhileSending?: boolean;
  /** Secondary submit shown beside Send while `isSending` with content.
   *  Chat uses it for "queue for the next turn". */
  queueAction?: { accessibilityLabel: string };

  /** Hard-disable. Used when chat has no usable agent. The pill shows
   *  `disabledReason` instead of `pillLabel`, and the pill is
   *  non-interactive (cannot expand). */
  disabled?: boolean;
  disabledReason?: string;

  /** When true the composer renders flush at the bottom of its parent
   *  WITHOUT the KeyboardStickyView keyboard-aware lift + safe-area
   *  inset. Chat's parent owns its own KeyboardAvoidingView and
   *  bottom-inset handling (chat.tsx), so the composer must not also
   *  apply them. Comment's parent does NOT handle keyboard, so the
   *  composer keeps the default `true`. */
  manageKeyboard?: boolean;
  /** Reduce vertical spacing in short project conversations. */
  layout?: ComposerLayout;
}

const emptyAttachments: ComposerAttachmentItem[] = [];

function makeLocalId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Serialises mention chips into the markdown link form the backend
 *  regex parser recognises. The string lands at the START of the
 *  outgoing content; mobile can't position mentions inline because the
 *  TextInput is plain. Acceptable semantic difference vs web/desktop's
 *  rich editor (web supports anywhere-in-text). */
export function serializeMentions(chips: MentionChip[]): string {
  return chips
    .map((m) => {
      const label =
        m.type === "issue"
          ? m.name
          : m.type === "all"
            ? "@all"
            : `@${m.name}`;
      return `[${label}](mention://${m.type}/${m.id})`;
    })
    .join(" ");
}

export function MessageComposer({
  onSubmit,
  mentionPickerPath,
  mentionScope,
  directChat = false,
  uploadContext,
  includeAttachmentMarkdown = false,
  placeholder,
  pillLabel,
  pillIcon = "chatbubble-ellipses-outline",
  value: controlledValue,
  onChangeText: controlledOnChange,
  replyTarget = null,
  onClearReplyTarget,
  isReplyCurrent,
  expandTrigger = null,
  isSending = false,
  renderStop,
  allowSubmitWhileSending = false,
  queueAction,
  disabled = false,
  disabledReason,
  manageKeyboard = true,
  layout = "standard",
}: Props) {
  const { colorScheme } = useColorScheme();
  const theme = THEME[colorScheme];
  const { t } = useT("chat");
  const resolvedPlaceholder = placeholder ?? t("composer.default_placeholder");
  const resolvedPillLabel = pillLabel ?? t("composer.default_placeholder");
  const insets = useSafeAreaInsets();
  const inputRef = useRef<TextInput>(null);
  const mentionPickerOpen = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [internalText, setInternalText] = useState("");
  const [localAttachments, setLocalAttachments] = useState<ComposerAttachmentItem[]>([]);
  const localRevision = useRef(0);
  const [submitting, setSubmitting] = useState(false);

  const draftDiscarded = useCallback(() => {
    if (!directChat || !mentionScope) return false;
    return !Object.values(useChatDraftsStore.getState().directScopes).includes(mentionScope);
  }, [directChat, mentionScope]);

  // A chat can unmount during upload or send. Resolve functional
  // updates against the latest items, including edits from a reopened tab.
  const scopedAttachments = useChatDraftsStore((s) =>
    mentionScope ? s.attachments[mentionScope] : undefined,
  );
  const attachments = mentionScope ? scopedAttachments ?? emptyAttachments : localAttachments;
  const setAttachments = useCallback((update: SetStateAction<ComposerAttachmentItem[]>) => {
    if (!mentionScope) {
      localRevision.current++;
      setLocalAttachments(update);
      return;
    }
    const store = useChatDraftsStore.getState();
    const current = store.attachments[mentionScope] ?? emptyAttachments;
    store.setAttachments(mentionScope, typeof update === "function" ? update(current) : update);
  }, [mentionScope]);

  // Hybrid controlled / uncontrolled pattern (React-canonical). Chat
  // passes `value`/`onChangeText` for cross-session draft persistence;
  // comment omits both and the composer manages local state.
  const isControlled =
    controlledValue !== undefined && controlledOnChange !== undefined;
  const text = isControlled ? controlledValue : internalText;
  const setText = useCallback(
    (next: string) => {
      if (isControlled) {
        controlledOnChange(next);
      } else {
        localRevision.current++;
        setInternalText(next);
      }
    },
    [isControlled, controlledOnChange],
  );

  const mentions = useMentionDraftStore((s) => mentionsFor(s, mentionScope));
  const removeMention = useMentionDraftStore((s) => s.remove);
  const clearMentions = useMentionDraftStore((s) => s.clear);
  const mounted = useRef(true);

  // Show a restored draft without opening the keyboard. Keep the editor
  // expanded if the user deletes the last character to start over.
  if (mentionScope && !disabled && !expanded &&
    ((!directChat && text) || mentions.length || attachments.length)) {
    setExpanded(true);
  }

  // Only unscoped composers share their chips with the next screen.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (!mentionScope) clearMentions();
    };
  }, [clearMentions, mentionScope]);

  useFocusEffect(
    useCallback(() => {
      if (!mentionPickerOpen.current) return;
      const frame = requestAnimationFrame(() => {
        mentionPickerOpen.current = false;
        if (!disabled) inputRef.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }, [disabled]),
  );

  // Auto-expand + focus when an `expandTrigger` changes. Comment uses
  // this to react to the long-press → reply flow setting a reply target.
  const [triggerSeen, setTriggerSeen] = useState<Props["expandTrigger"]>(null);
  if (triggerSeen !== expandTrigger && !disabled) {
    setTriggerSeen(expandTrigger);
    if (expandTrigger) setExpanded(true);
  }
  useEffect(() => {
    if (!expanded || !triggerSeen || disabled) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [expanded, triggerSeen, disabled]);

  const { canSend, showStop, showQueue } = composerActions({
    isSending,
    allowSubmitWhileSending,
    hasStop: !!renderStop,
    hasQueueAction: !!queueAction,
    hasContent: text.trim().length > 0 || mentions.length > 0 ||
      (includeAttachmentMarkdown && attachments.length > 0),
    hasInFlightUpload: attachments.some((a) =>
      includeAttachmentMarkdown ? a.status !== "completed" || !a.id : a.status === "uploading",
    ),
    submitting,
    disabled,
  });

  const expand = useCallback(() => {
    if (disabled) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setExpanded(true);
    // Tapping the pill = "I want to write a new message". Drop any
    // lingering reply target so a stale chip from a prior long-press →
    // dismiss-without-send cycle doesn't bleed into the fresh draft.
    onClearReplyTarget?.();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [disabled, onClearReplyTarget]);

  const handleSubmit = useCallback(async (queue: boolean) => {
    if (!canSend) return;
    const epoch = currentSessionEpoch();
    const textSnap = text;
    const mentionsSnap = mentions;
    const attachmentsSnap = attachments;

    const mentionMd = serializeMentions(mentionsSnap);
    const body = [mentionMd, textSnap.trim()].filter(Boolean).join(" ");
    const blocks = body ? [body] : [];
    const activeIds: string[] = [];
    for (const item of attachmentsSnap) {
      if (item.status !== "completed" || !item.id) continue;
      activeIds.push(item.id);
      if (includeAttachmentMarkdown) {
        const label = item.filename.replace(/[\r\n]+/g, " ").replace(/[\\[\]()]/g, "\\$&");
        const prefix = item.mimeType.startsWith("image/") ? "!" : "!file";
        blocks.push(`${prefix}[${label}](${attachmentDownloadPath(item.id)})`);
      }
    }
    const content = blocks.join("\n\n");

    // Optimistic clear: text + chips empty out immediately so the next
    // typing tick doesn't double-include them. Restored on rejection.
    setText("");
    setAttachments([]);
    clearMentions(mentionScope);
    setSubmitting(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    // Snapshot after the optimistic clear. Typing then deleting, changing
    // the reply target or editing chips all supersede the old request.
    const submittedRevision = localRevision.current;
    let edited = false;
    const unsubscribeMentions = useMentionDraftStore.subscribe((next, prev) => {
      if (mentionsFor(next, mentionScope) !== mentionsFor(prev, mentionScope)) edited = true;
    });
    const unsubscribeDraft = mentionScope && isControlled
      ? useChatDraftsStore.subscribe((next, prev) => {
        if (next.drafts[mentionScope] !== prev.drafts[mentionScope] ||
          next.attachments[mentionScope] !== prev.attachments[mentionScope] ||
          (next.directScopes !== prev.directScopes && draftDiscarded())) edited = true;
      })
      : undefined;
    const superseded = () => sessionEpochChanged(epoch) || edited ||
      localRevision.current !== submittedRevision || isReplyCurrent?.() === false;
    try {
      await onSubmit({
        content,
        attachmentIds: activeIds,
        mentions: mentionsSnap,
        queue,
      });
      if (!mounted.current || superseded()) return;
      if (replyTarget) onClearReplyTarget?.();
      // Success → fully exit composing mode. Explicit triple-step
      // because a missing blur leaves the keyboard up; missing
      // Keyboard.dismiss races on iOS when focus is in-flight; missing
      // setExpanded(false) leaves the expanded card on screen.
      inputRef.current?.blur();
      Keyboard.dismiss();
      setExpanded(false);
    } catch {
      if (superseded()) return;
      if (mounted.current || isControlled) setText(textSnap);
      if (!mounted.current && !mentionScope) return;
      setAttachments(attachmentsSnap);
      mentionsSnap.forEach((m) =>
        useMentionDraftStore.getState().toggle(m, mentionScope),
      );
      if (directChat && mentionScope) useChatDraftsStore.getState().rememberRestoredOpening(mentionScope);
    } finally {
      unsubscribeMentions();
      unsubscribeDraft?.();
      if (mounted.current && !sessionEpochChanged(epoch)) setSubmitting(false);
    }
  }, [
    canSend,
    text,
    mentions,
    attachments,
    includeAttachmentMarkdown,
    setAttachments,
    isControlled,
    setText,
    clearMentions,
    mentionScope,
    directChat,
    draftDiscarded,
    onSubmit,
    isReplyCurrent,
    replyTarget,
    onClearReplyTarget,
  ]);

  /** Streams a picked asset to /api/upload-file, updating the matching
   *  thumbnail's status as it goes. Pulled out so retry can call it
   *  again without re-opening the picker. */
  const startUpload = useCallback(
    async (
      localId: string,
      asset: { uri: string; name: string; type: string },
    ) => {
      const epoch = currentSessionEpoch();
      try {
        const result = await api.uploadFile(asset, uploadContext);
        if (sessionEpochChanged(epoch)) return;
        setAttachments((prev) =>
          prev.map((it) =>
            it.localId === localId
              ? {
                  ...it,
                  status: "completed",
                  id: result.id,
                  url: result.url,
                  downloadUrl: result.download_url,
                }
              : it,
          ),
        );
      } catch (err) {
        if (sessionEpochChanged(epoch)) return;
        const message = isStorageLimitReached(err)
          ? t("editor:upload.storage_full_title")
          : err instanceof Error
            ? err.message
            : t("common:states.error");
        setAttachments((prev) =>
          prev.map((it) =>
            it.localId === localId
              ? { ...it, status: "failed", error: message }
              : it,
          ),
        );
      }
    },
    [uploadContext, t, setAttachments],
  );

  const onImagePress = useCallback(async () => {
    const epoch = currentSessionEpoch();
    const picker = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      quality: 1,
    });
    if (sessionEpochChanged(epoch) || draftDiscarded() || picker.canceled) return;
    const picked = picker.assets[0];
    if (!picked) return;
    if (picked.fileSize != null && picked.fileSize > MAX_FILE_SIZE) {
      Alert.alert(
        t("composer.file_too_large_title"),
        t("composer.file_too_large_message"),
      );
      return;
    }
    const filename = picked.fileName ?? `image-${Date.now()}.jpg`;
    const mimeType = picked.mimeType ?? "image/jpeg";
    const localId = makeLocalId();
    setAttachments((prev) => [
      ...prev,
      {
        localId,
        localUri: picked.uri,
        filename,
        mimeType,
        status: "uploading",
      },
    ]);
    requestAnimationFrame(() => inputRef.current?.focus());
    await startUpload(localId, {
      uri: picked.uri,
      name: filename,
      type: mimeType,
    });
  }, [startUpload, setAttachments, t, draftDiscarded]);

  const onFilePress = useCallback(async () => {
    const epoch = currentSessionEpoch();
    const picker = await DocumentPicker.getDocumentAsync({
      type: "*/*",
      copyToCacheDirectory: true,
    });
    if (sessionEpochChanged(epoch) || draftDiscarded() || picker.canceled) return;
    const picked = picker.assets[0];
    if (!picked) return;
    if (picked.size != null && picked.size > MAX_FILE_SIZE) {
      Alert.alert(
        t("composer.file_too_large_title"),
        t("composer.file_too_large_message"),
      );
      return;
    }
    const mimeType = picked.mimeType ?? "application/octet-stream";
    const localId = makeLocalId();
    setAttachments((prev) => [
      ...prev,
      {
        localId,
        localUri: picked.uri,
        filename: picked.name,
        mimeType,
        status: "uploading",
      },
    ]);
    requestAnimationFrame(() => inputRef.current?.focus());
    await startUpload(localId, {
      uri: picked.uri,
      name: picked.name,
      type: mimeType,
    });
  }, [startUpload, setAttachments, t, draftDiscarded]);

  const onRemoveAttachment = useCallback((localId: string) => {
    setAttachments((prev) => prev.filter((it) => it.localId !== localId));
  }, [setAttachments]);

  const onRetryAttachment = useCallback(
    (localId: string) => {
      const item = attachments.find((it) => it.localId === localId);
      if (!item) return;
      setAttachments((prev) =>
        prev.map((it) =>
          it.localId === localId
            ? { ...it, status: "uploading", error: undefined }
            : it,
        ),
      );
      void startUpload(localId, {
        uri: item.localUri,
        name: item.filename,
        type: item.mimeType,
      });
    },
    [attachments, startUpload, setAttachments],
  );

  const onAtPress = useCallback(() => {
    Haptics.selectionAsync().catch(() => {});
    // Keep an empty composer mounted while the picker owns focus. Explicitly
    // blur so Android can reopen the keyboard when the composer is focused again.
    mentionPickerOpen.current = true;
    inputRef.current?.blur();
    router.push(mentionPickerPath);
  }, [mentionPickerPath]);

  /** Auto-collapse to pill when input loses focus AND nothing's worth
   *  keeping the composer expanded for. Deferred one tick so a toolbar
   *  IconButton tap (which briefly resigns first responder) doesn't
   *  trigger a collapse before its onPress runs. */
  const onBlur = useCallback(() => {
    const blurredInput = inputRef.current;
    const revision = localRevision.current;
    setTimeout(() => {
      // A successful send can unmount this input before the next one gets focus.
      if (inputRef.current !== blurredInput) return;
      if (mentionPickerOpen.current || replyTarget) return;
      if (revision !== localRevision.current || isReplyCurrent?.() === false) return;
      const empty =
        text.trim().length === 0 &&
        attachments.length === 0 &&
        mentions.length === 0;
      if (empty && !inputRef.current?.isFocused()) {
        setExpanded(false);
      }
    }, 80);
  }, [text, attachments.length, mentions.length, replyTarget, isReplyCurrent]);

  const compact = layout !== "standard";
  const singleRow = layout === "singleRow";
  const inlineAttachments = singleRow || layout === "inline";
  // Override the icon button's tablet breakpoint in compact split windows.
  const toolSize = compact ? "h-8 w-8 sm:h-8 sm:w-8" : "h-8 w-8";
  const pillContent = (
    <View
      className="border-t border-border bg-background px-3 pt-2"
      style={{ paddingBottom: (manageKeyboard ? insets.bottom : 0) + 8 }}
    >
      <Pressable
        onPress={expand}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={pillLabel}
        accessibilityState={{ disabled }}
        className="flex-row items-center gap-2 h-11 px-4 rounded-full bg-secondary active:opacity-80"
      >
        <Ionicons
          name={pillIcon}
          size={18}
          color={theme.mutedForeground}
        />
        <Text className="text-base text-muted-foreground">
          {disabled && disabledReason ? disabledReason : resolvedPillLabel}
        </Text>
      </Pressable>
    </View>
  );

  // Keep reply context and its cancel action in the scrollable chip strip
  // when a separate preview would consume the editor's last line.
  const compactReply = compact && replyTarget && (
    <Pressable
      className="h-7 flex-row items-center gap-1 rounded-full bg-background px-2"
      onPress={onClearReplyTarget}
      accessibilityRole="button"
      accessibilityLabel={t("composer.cancel_reply")}
    >
      <Text className="text-xs" numberOfLines={1}>
        {t("composer.replying_to", { name: replyTarget.actorName })}
      </Text>
      <Ionicons name="close-circle" size={16} color={theme.mutedForeground} />
    </Pressable>
  );
  const tools = (
    <>
      <IconButton
        name="at"
        iconSize={20}
        color={mentions.length > 0 ? theme.primary : undefined}
        onPress={onAtPress}
        accessibilityLabel={t("composer.mention")}
        className={toolSize}
      />
      <IconButton
        name="image-outline"
        iconSize={20}
        onPress={onImagePress}
        accessibilityLabel={t("composer.upload_image")}
        className={toolSize}
      />
      <IconButton
        name="attach-outline"
        iconSize={20}
        onPress={onFilePress}
        accessibilityLabel={t("composer.upload_file")}
        className={toolSize}
      />
    </>
  );
  const chips = inlineAttachments || compactReply || mentions.length || attachments.length ? (
    <ComposerAttachmentRow
      tools={inlineAttachments ? tools : undefined}
      mentions={mentions}
      attachments={attachments}
      onRemoveMention={(type, id) => removeMention(type, id, mentionScope)}
      onRemoveAttachment={onRemoveAttachment}
      onRetryAttachment={onRetryAttachment}
    >
      {compactReply}
    </ComposerAttachmentRow>
  ) : null;

  const expandedContent = (
    <View
      className={singleRow ? "bg-background px-1" : "bg-background px-3 gap-2"}
      style={{
        flexShrink: manageKeyboard ? 0 : 1,
        paddingTop: compact ? 0 : 8,
        paddingBottom: (manageKeyboard ? insets.bottom : 0) + (singleRow ? 0 : compact ? 2 : 4),
      }}
    >
      {!compact && replyTarget && (
        <View className="px-3 py-1.5 rounded-md bg-secondary/60 gap-0.5">
          <View className="flex-row items-center gap-2">
            <Ionicons
              name="return-up-back"
              size={14}
              color={theme.mutedForeground}
            />
            <Text
              className="flex-1 text-xs font-medium text-muted-foreground"
              numberOfLines={1}
            >
              {t("composer.replying_to", { name: replyTarget.actorName })}
            </Text>
            <Pressable
              onPress={onClearReplyTarget}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t("composer.cancel_reply")}
            >
              <Ionicons
                name="close-circle"
                size={16}
                color={theme.mutedForeground}
              />
            </Pressable>
          </View>
          {replyTarget.preview ? (
            <Text
              className="text-xs text-muted-foreground pl-5"
              numberOfLines={2}
            >
              {stripMarkdown(replyTarget.preview)}
            </Text>
          ) : null}
        </View>
      )}

      <View
        className="shrink rounded-2xl border border-border bg-secondary"
        style={[continuousCorners, singleRow && { flexDirection: "row", alignItems: "center", borderWidth: 0 }]}
      >
        {chips && !inlineAttachments && (
          <View className="px-2" style={{ paddingTop: compact ? 0 : 8, paddingBottom: compact ? 0 : 4 }}>
            {chips}
          </View>
        )}

        <TextInput
          ref={inputRef}
          value={text}
          onChangeText={setText}
          onBlur={onBlur}
          placeholder={resolvedPlaceholder}
          placeholderTextColor={theme.mutedForeground}
          multiline
          editable={!disabled}
          className={singleRow ? "px-1.5 py-0 text-base text-foreground"
            : compact ? "px-4 py-1 text-base text-foreground" : "px-4 pt-3 pb-1 text-base text-foreground"}
          style={{
            flexShrink: 1,
            minHeight: singleRow ? 32 : 40,
            maxHeight: singleRow ? 32 : 140,
            textAlignVertical: singleRow ? "center" : "top",
            ...(singleRow && { flex: 1 }),
          }}
        />

        <View
          className={singleRow ? "flex-row items-center px-0" : "flex-row items-center px-2"}
          // Yoga resolves this against the actual card width, including in
          // split view. Only the secondary tools and chips scroll horizontally.
          style={singleRow
            ? { width: "66%", paddingTop: 0, paddingBottom: 0 }
            : { paddingTop: compact ? 2 : 4, paddingBottom: compact ? 2 : 8 }}
        >
          {!inlineAttachments && tools}
          <View style={{ flex: 1, minWidth: 0 }}>
            {inlineAttachments && chips}
          </View>
          {singleRow && (
            <IconButton
              name="chevron-down"
              iconSize={20}
              onPress={() => Keyboard.dismiss()}
              accessibilityLabel={t("composer.hide_keyboard")}
              className={toolSize}
            />
          )}
          {showQueue && queueAction ? (
            <IconButton
              name="time-outline"
              iconSize={20}
              onPress={() => void handleSubmit(true)}
              disabled={!canSend}
              // No trailing slop: Send's 12pt slop already reaches into the
              // gap, and an overlap would let a Queue tap land on Send.
              hitSlop={{ top: 12, bottom: 12, left: singleRow ? 0 : 8, right: 0 }}
              className={`mr-4 ${toolSize}`}
              accessibilityLabel={queueAction.accessibilityLabel}
              accessibilityState={{ disabled: !canSend }}
            />
          ) : null}
          {showStop && renderStop ? (
            renderStop()
          ) : (
            <IconButton
              name="arrow-up"
              iconSize={18}
              color={theme.primaryForeground}
              variant="default"
              onPress={() => void handleSubmit(false)}
              disabled={!canSend}
              hitSlop={singleRow ? 0 : 12}
              className={`${toolSize} rounded-full`}
              accessibilityLabel={t("composer.send")}
              accessibilityState={{ disabled: !canSend }}
            />
          )}
        </View>
      </View>
    </View>
  );

  const body = expanded ? expandedContent : pillContent;

  // When the parent owns keyboard handling (chat.tsx wraps in
  // KeyboardAvoidingView + SafeAreaView), skip the KeyboardStickyView —
  // double-stacking causes the composer to jump twice on keyboard show.
  if (!manageKeyboard) return body;

  return (
    <KeyboardStickyView offset={{ closed: 0, opened: insets.bottom }}>
      {body}
    </KeyboardStickyView>
  );
}
