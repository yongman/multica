import { useLayoutEffect, useRef } from "react";
import { Modal, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useNavigation } from "expo-router";
import type { IssueStatus } from "@multica/core/types";
import { IconButton } from "@/components/ui/icon-button";
import { useUpdateIssue } from "@/data/mutations/issues";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { StatusPickerBody } from "./status-picker-body";

export function AndroidStatusPicker({ issueId, wsId, status, onClose }: {
  issueId: string;
  wsId: string;
  status: IssueStatus;
  onClose: () => void;
}) {
  const update = useUpdateIssue(issueId);
  const { t } = useT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const epoch = useRef(currentSessionEpoch());
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    // A notification can open another issue while this screen stays mounted.
    const unsubscribe = navigation.addListener("blur", () => {
      active.current = false;
      onClose();
    });
    return () => {
      active.current = false;
      unsubscribe();
    };
  }, [navigation, onClose]);

  // A second tap can be delivered before the native dialog finishes closing.
  function close(next?: IssueStatus) {
    if (!active.current) return;
    active.current = false;
    onClose();
    if (next && next !== status && navigation.isFocused() && !sessionEpochChanged(epoch.current) &&
        useWorkspaceStore.getState().currentWorkspaceId === wsId) {
      update.mutate({ status: next });
    }
  }

  return (
    <Modal transparent visible onRequestClose={() => close()} statusBarTranslucent>
      <View className="flex-1 justify-end bg-black/40">
        <Pressable className="absolute inset-0" accessible={false} onPress={() => close()} />
        <View
          accessibilityViewIsModal
          className="rounded-t-2xl bg-background"
          style={{
            maxHeight: "85%",
            paddingBottom: insets.bottom,
            paddingHorizontal: Math.max(insets.left, insets.right),
          }}
        >
          <View className="items-end px-2 pt-1">
            <IconButton
              name="close"
              className="size-11"
              accessibilityLabel={t("common:actions.close")}
              onPress={() => close()}
            />
          </View>
          <StatusPickerBody value={status} onChange={close} />
        </View>
      </View>
    </Modal>
  );
}
