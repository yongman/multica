import { router } from "expo-router";
import { AutomationScreen } from "@/components/automation/controls";
import { Editor } from "@/components/automation/editor";

export default function NewRoutine() {
  return <AutomationScreen>{(ws) => <Editor ws={ws} close={() => router.back()} />}</AutomationScreen>;
}
