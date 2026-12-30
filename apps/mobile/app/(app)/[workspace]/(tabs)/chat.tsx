import { useBottomTabBarHeight } from "expo-router/tabs";
import { DirectChat } from "@/components/chat/direct-chat";

export default function ChatTab() {
  const tabBarHeight = useBottomTabBarHeight();
  return <DirectChat tabBarHeight={tabBarHeight} />;
}
