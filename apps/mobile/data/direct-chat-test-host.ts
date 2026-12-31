// Native controls shared by the direct chat component suites.
import { createElement, type ReactNode } from "react";
import { vi } from "vitest";

process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
export const host = {
  issueId: "00000000-0000-4000-8000-000000000011",
  params: undefined as Record<string, string> | undefined,
  replace: vi.fn(),
  pickAgent: vi.fn<(agent: { id: string }) => void>(),
  typeText: vi.fn<(text: string) => void>(),
};

type ButtonProps = { accessibilityLabel: string; onPress: () => void; disabled?: boolean };
function Button({ accessibilityLabel, onPress, disabled, children }: ButtonProps & { children?: ReactNode }) {
  return createElement("button", { onClick: onPress, disabled, id: accessibilityLabel }, children);
}
function Container({ children }: { children: ReactNode }) { return children; }
export function SessionList({ data, renderItem, ListEmptyComponent }: {
  data: { id: string }[];
  renderItem: (row: { item: { id: string } }) => ReactNode;
  ListEmptyComponent: ReactNode;
}) {
  return data.length ? data.map(item =>
    createElement("div", { key: item.id }, renderItem({ item })),
  ) : ListEmptyComponent;
}
vi.mock("react-native", () => ({
  FlatList: SessionList,
  View: Container, ActivityIndicator: Container, Pressable: Button, Platform: { OS: "android" },
  TextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => {
    host.typeText.mockImplementation(onChangeText);
    return null;
  },
  Alert: { alert: vi.fn() }, Keyboard: { dismiss: vi.fn() },
  Networking: { clearCookies: (done: () => void) => done() },
}));
vi.mock("react-native-reanimated", () => ({}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardStickyView: Container,
  useWindowDimensions: () => ({ width: 360, height: 568 }),
}));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("expo-router/tabs", () => ({ useBottomTabBarHeight: () => 72 }));
vi.mock("expo-router", () => ({
  useNavigation: () => ({}), router: { replace: host.replace }, Stack: { Screen: () => null }, useFocusEffect: vi.fn(), useIsFocused: () => true,
  useLocalSearchParams: () => host.params ?? { workspace: "test", id: host.issueId },
}));
vi.mock("@/components/ui/button", () => ({ Button }));
vi.mock("expo-haptics", () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: {} }));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: "file:///a", name: "a.txt" }] }),
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.9.31" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null, setItemAsync: vi.fn() }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
vi.mock("@/components/ui/keyboard-avoiding-view", () => ({ KeyboardAvoidingView: Container }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: Button }));
vi.mock("@/components/ui/text", () => ({ Text: Container }));
vi.mock("@/components/ui/header", () => ({ Header: () => null }));
vi.mock("@/components/issue/composer-attachment-row", () => ({ ComposerAttachmentRow: () => null }));
vi.mock("@/components/chat/chat-title-button", () => ({ ChatTitleButton: () => null }));
vi.mock("@/components/chat/chat-session-actions", () => ({ ChatSessionActions: () => null }));
vi.mock("@/components/chat/agent-picker-sheet", () => ({
  AgentPickerSheet: ({ onPick }: { onPick: (agent: { id: string }) => void }) => {
    host.pickAgent.mockImplementation(onPick);
    return null;
  },
}));
vi.mock("@/components/chat/no-agent-banner", () => ({ NoAgentBanner: () => null }));
vi.mock("@/components/chat/offline-banner", () => ({ OfflineBanner: () => null }));
vi.mock("@/components/chat/runtime-required-banner", () => ({ RuntimeRequiredBanner: () => null }));
vi.mock("@/lib/theme", () => ({ THEME: { light: {} } }));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/workspace-agent-availability", () => ({ useWorkspaceAgentAvailability: () => "online" }));
vi.mock("@/lib/use-agent-presence", () => ({ useAgentPresence: () => "loading" }));
vi.mock("@/data/auth-store", () => ({ useAuthStore: () => "owner" }));
