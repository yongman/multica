/**
 * Chat composer — thin wrapper around the shared `<MessageComposer>` with
 * chat-specific wiring:
 *
 *   - **Controlled text**: parent (chat.tsx) owns the draft via
 *     `useChatDraftsStore` so switching sessions rehydrates the right
 *     draft. Pass `value` + `onChangeText` through.
 *   - **Stop button**: while an agent task is running for the active
 *     session, `sending` flips true and we replace the Send button slot
 *     with a Stop affordance (filled foreground bg + stop glyph). Tap →
 *     `onStop()` cancels the in-flight task.
 *   - **Send during a reply**: when the server accepts follow-ups
 *     (`allowSendWhileSending`), typed content swaps Stop for Send, which
 *     asks to add the message to the running reply, plus a Queue action
 *     for the next turn. Mirrors web's ChatInput action slot.
 *   - **Mention picker mode=chat**: chat is user ↔ single agent so
 *     @member / @agent / @squad / @all are noise + would notify the
 *     wrong people. Picker route honors `?mode=chat` and surfaces only
 *     Issues (useful for "reference this ticket for context").
 *   - **No reply target**: chat is a flat conversation; passes no
 *     reply chip.
 *   - **No upload context**: chat attachments are session-scoped; the
 *     server back-fills `chat_message_id` on each row when the message
 *     persists (server-side). `MessageComposer` calls `api.uploadFile`
 *     without `{ issueId, commentId }`.
 *   - **Parent owns keyboard**: chat.tsx wraps in KeyboardAvoidingView +
 *     SafeAreaView, so `manageKeyboard={false}` prevents the composer
 *     from double-stacking its own keyboard handling.
 *
 * Previously a hand-written 400-LOC twin of inline-comment-composer.tsx;
 * now ~50 LOC plus the StopButton subcomponent.
 */
import { useCallback } from "react";
import { Alert, Pressable, View } from "react-native";
import type { SendChatMessageResponse } from "@multica/core/types";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { MessageComposer, type ComposerLayout } from "@/components/composer/message-composer";
import { useWorkspaceStore } from "@/data/workspace-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useColorScheme } from "@/lib/use-color-scheme";
import { THEME } from "@/lib/theme";
import { useT } from "@/lib/i18n";

interface Props {
  layout?: ComposerLayout;
  expandTrigger?: string;
  mentionScope?: string;
  /** Current draft text (controlled). Empty string = no draft. */
  value: string;
  /** Fired on every keystroke. The caller writes to the drafts store. */
  onChangeText: (next: string) => void;
  /** Send the serialised markdown content + the completed attachments'
   *  server ids. Caller resets the input by setting `value=""` after a
   *  successful send. */
  onSend: (
    content: string,
    attachmentIds: string[],
    options?: { queue?: boolean },
  ) => Promise<SendChatMessageResponse | void> | void;
  /** Cancel the in-flight agent task. Only callable while `sending===true`. */
  onStop: () => void;
  /** True while an agent task is running for the active session. The
   *  composer swaps Send for Stop. */
  sending: boolean;
  /** Queued tasks remain busy, but do not expose Stop without draft restore. */
  allowStop?: boolean;
  /** The server accepts sends while `sending` (queue-capable). Older
   *  servers keep the composer stop-only during a run. */
  allowSendWhileSending?: boolean;
  canSupplement?: boolean;
  /** Hard-disable typing + send. Used when there's no usable agent in the
   *  workspace or the session is archived (legacy). */
  disabled?: boolean;
  /** When `disabled`, replaces the pill label with the reason. */
  disabledReason?: string;
}

const IS_IOS = process.env.EXPO_OS === "ios";

export function ChatComposer({
  layout,
  expandTrigger,
  mentionScope,
  value,
  onChangeText,
  onSend,
  onStop,
  sending,
  allowStop = true,
  allowSendWhileSending = false,
  canSupplement = true,
  disabled = false,
  disabledReason,
}: Props) {
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { t } = useT("chat");

  const onSubmit = useCallback(
    async ({
      content,
      attachmentIds,
      queue,
    }: {
      content: string;
      attachmentIds: string[];
      queue: boolean;
    }) => {
      const epoch = currentSessionEpoch();
      const result = await onSend(content, attachmentIds, queue ? { queue: true } : undefined);
      if (sessionEpochChanged(epoch)) return;
      // A partial bind still committed the message. Replaying it would duplicate the turn.
      const bound = result?.attachment_ids;
      if (bound && attachmentIds.some((id) => !bound.includes(id))) {
        Alert.alert(t("alerts.attachments_missing"));
      }
    },
    [onSend, t],
  );

  const handleStop = useCallback(() => {
    if (IS_IOS) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    onStop();
  }, [onStop]);

  return (
    <MessageComposer
      includeAttachmentMarkdown
      layout={layout}
      expandTrigger={expandTrigger}
      mentionScope={mentionScope}
      value={value}
      onChangeText={onChangeText}
      onSubmit={onSubmit}
      mentionPickerPath={{
        pathname: "/[workspace]/mention-picker",
        params: { workspace: wsSlug ?? "", mode: "chat", mentionScope },
      }}
      placeholder={
        sending && !allowSendWhileSending
          ? t("composer.working")
          : t("composer.message")
      }
      pillLabel={
        sending
          ? t("composer.working")
          : disabled
            ? (disabledReason ?? t("composer.unavailable"))
            : t("composer.message")
      }
      pillIcon="chatbubble-ellipses-outline"
      disabled={disabled}
      disabledReason={disabledReason}
      isSending={sending}
      renderStop={allowStop ? () => <StopButton onPress={handleStop} /> : undefined}
      allowSubmitWhileSending={allowSendWhileSending}
      queueAction={canSupplement ? { accessibilityLabel: t("composer.queue") } : undefined}
      manageKeyboard={false}
    />
  );
}

function StopButton({ onPress }: { onPress: () => void }) {
  const { colorScheme } = useColorScheme();
  const { t } = useT("chat");
  const theme = THEME[colorScheme];
  return (
    <Animated.View
      key="stop"
      entering={FadeIn.duration(120)}
      exiting={FadeOut.duration(120)}
    >
      <Pressable
        onPress={onPress}
        className="h-8 w-8 items-center justify-center rounded-full bg-foreground active:opacity-80"
        hitSlop={12}
        accessibilityRole="button"
        accessibilityLabel={t("composer.stop_agent")}
      >
        <View
          style={{
            width: 10,
            height: 10,
            backgroundColor: theme.background,
            borderRadius: 1.5,
          }}
        />
      </Pressable>
    </Animated.View>
  );
}
