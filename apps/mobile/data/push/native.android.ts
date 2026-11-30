import { requireOptionalNativeModule } from "expo";
import type { NativeTaskPush } from "./native";

export const taskPush = requireOptionalNativeModule<NativeTaskPush>("TaskPush");
export function retireTaskPush(): void { taskPush?.retire(); }
