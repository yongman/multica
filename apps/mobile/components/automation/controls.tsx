import { createContext, useContext, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Stack, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Button, type ButtonProps } from "@/components/ui/button";
import { KeyboardAvoidingView } from "@/components/ui/keyboard-avoiding-view";
import { Text } from "@/components/ui/text";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { agentListOptions } from "@/data/queries/agents";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";
import { ApiError } from "@/data/api";
import { automationAccess, type QuietHours } from "@/data/automation";
import { useAuthStore } from "@/data/auth-store";
import { memberListOptions } from "@/data/queries/members";
import { type RelatedData, useAutomationMutation } from "@/data/queries/automation";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { memberRoleOf } from "@/lib/member-role";
import { cn } from "@/lib/utils";

export function useAutomationAgents(ws: string) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const members = useQuery(memberListOptions(ws));
  const role = memberRoleOf(members.data, userId);
  return useQuery({
    ...agentListOptions(ws),
    select: (agents) =>
      agents.filter(
        (agent) =>
          !agent.archived_at &&
          isAgentRuntimeBound(agent) &&
          canAssignAgentToIssue(agent, { userId, role }).allowed,
      ),
  });
}

// Keep the mounted form on transport or server failures. An authoritative
// denial or missing resource must immediately discard its cached editor.
export function canShowAutomationData(error: unknown) {
  return !(error instanceof ApiError && [401, 403, 404, 410].includes(error.status));
}

export function AutomationScreen({ children }: { children: (ws: string, admin: boolean) => ReactNode }) {
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const { t } = useT("automation");
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId);
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const user = useAuthStore((s) => s.user?.id);
  const members = useQuery({ ...memberListOptions(ws), staleTime: 0 });
  const access = automationAccess(memberRoleOf(members.data, user));
  return (
    <SafeAreaView edges={["bottom"]} className="flex-1 bg-background">
      <Stack.Screen options={{ title: t("title") }} />
      <KeyboardAvoidingView automaticOffset className="flex-1" behavior="padding">
        <ScrollView
          key={`${ws}:${user}`}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: 16, gap: 16 }}
        >
          <QueryState query={members} />
          {members.data &&
            canShowAutomationData(members.error) &&
            (ws && workspace === slug && access.visible ? (
              children(ws, access.admin)
            ) : (
              <Text>{t("denied")}</Text>
            ))}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function QueryState({
  query,
}: {
  query: { isPending: boolean; error: unknown; refetch: () => unknown };
}) {
  const { t } = useT("automation");
  if (query.isPending) return <ActivityIndicator />;
  if (!query.error) return null;
  const denied = query.error instanceof ApiError && query.error.status === 403;
  return (
    <View className="gap-2">
      <Text className="text-destructive">{t(denied ? "denied" : "failedLoad")}</Text>
      <FormButton variant="outline" onPress={() => query.refetch()}>
        <Text>{t("retry")}</Text>
      </FormButton>
    </View>
  );
}

type Operation<T> = {
  ws: string;
  action: () => Promise<T>;
  onSuccess?: (data: T) => void;
  disabled?: boolean;
  related?: RelatedData;
};

function useOperation<T>({ ws, action, onSuccess, related }: Operation<T>) {
  const { t } = useT("automation");
  const mutation = useAutomationMutation<T>();
  const run = () =>
    mutation.mutate(
      { ws, action, related },
      {
        onSuccess: (result) => {
          if (useWorkspaceStore.getState().currentWorkspaceId === ws) onSuccess?.(result);
        },
        onError: (error) =>
          Alert.alert(
            t("failed"),
            error instanceof ApiError && error.status === 403 ? t("denied") : error.message,
          ),
      },
    );
  return { run, isPending: mutation.isPending };
}

// Keep the displayed values identical to the submitted snapshot, including
// while a mutation is paused offline. A rejected save unlocks the same form.
const Saving = createContext(false);

export function FormButton({ disabled, ...props }: ButtonProps) {
  const saving = useContext(Saving);
  return <Button {...props} disabled={saving || disabled} />;
}

export function SaveForm<T>({
  children,
  close,
  ...operation
}: Operation<T> & {
  children: ReactNode;
  close: () => void;
}) {
  const { t } = useT("automation");
  const { run, isPending } = useOperation(operation);
  return (
    <Saving.Provider value={isPending}>
      {children}
      <Actions>
        <Button size="sm" disabled={operation.disabled || isPending} onPress={run}>
          {isPending ? <ActivityIndicator /> : <Text>{t("save")}</Text>}
        </Button>
        <Button size="sm" variant="outline" disabled={isPending} onPress={close}>
          <Text>{t("cancel")}</Text>
        </Button>
      </Actions>
    </Saving.Provider>
  );
}

export function Action<T>({
  label,
  confirm,
  primary,
  ...operation
}: Operation<T> & {
  label: string;
  confirm?: string;
  primary?: boolean;
}) {
  const { t } = useT("automation");
  const { run, isPending } = useOperation(operation);
  return (
    <Button
      size="sm"
      variant={primary ? "default" : "outline"}
      disabled={operation.disabled || isPending}
      onPress={() =>
        confirm
          ? Alert.alert(label, confirm, [
              { text: t("cancel"), style: "cancel" },
              { text: label, style: "destructive", onPress: run },
            ])
          : run()
      }
    >
      {isPending ? <ActivityIndicator /> : <Text>{label}</Text>}
    </Button>
  );
}

export function Card({ children }: { children: ReactNode }) {
  return <View className="gap-3 rounded-xl border border-border bg-card p-4">{children}</View>;
}
export function Actions({ children }: { children: ReactNode }) {
  return <View className="flex-row flex-wrap items-center gap-2">{children}</View>;
}
export function Field({
  label,
  value,
  onChange,
  multiline,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  multiline?: boolean;
  placeholder?: string;
}) {
  const saving = useContext(Saving);
  return (
    <View className="gap-1.5">
      <Text className="text-sm font-medium">{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        editable={!saving}
        onChangeText={saving ? undefined : onChange}
        multiline={multiline}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        className={cn(
          "rounded-lg border border-border bg-background px-3 py-2 text-base text-foreground",
          multiline && "min-h-24 max-h-56",
        )}
        textAlignVertical={multiline ? "top" : "center"}
      />
    </View>
  );
}
export function Choices({
  options,
  selected,
  onSelect,
}: {
  options: [string, string][];
  selected: string | string[];
  onSelect: (id: string) => void;
}) {
  const saving = useContext(Saving);
  return (
    <Actions>
      {options.map(([id, label]) => {
        const active = Array.isArray(selected) ? selected.includes(id) : selected === id;
        return (
          <Pressable
            key={id}
            accessibilityRole="button"
            disabled={saving}
            accessibilityState={{ selected: active, disabled: saving }}
            onPress={() => onSelect(id)}
            className={cn(
              "max-w-full rounded-lg border px-3 py-2",
              active ? "border-primary bg-primary" : "border-border",
            )}
          >
            <Text className={cn("text-sm", active && "text-primary-foreground")}>{label}</Text>
          </Pressable>
        );
      })}
    </Actions>
  );
}
export function Options({
  values,
  selected,
  onSelect,
}: {
  values: string[];
  selected: string;
  onSelect: (value: string) => void;
}) {
  const { t } = useT("automation");
  return (
    <Choices options={values.map((value) => [value, t(value)])} selected={selected} onSelect={onSelect} />
  );
}
export function Pager({
  page,
  total,
  setPage,
}: {
  page: number;
  total: number;
  setPage: (page: number) => void;
}) {
  const { t } = useT("automation");
  if (!page && total <= 20) return null;
  return (
    <Actions>
      <Button variant="outline" disabled={!page} onPress={() => setPage(page - 1)}>
        <Text>{t("previous")}</Text>
      </Button>
      <Text>
        {page + 1} / {Math.ceil(total / 20)}
      </Text>
      <Button variant="outline" disabled={(page + 1) * 20 >= total} onPress={() => setPage(page + 1)}>
        <Text>{t("next")}</Text>
      </Button>
    </Actions>
  );
}
export const localTime = (date?: string | null) => (date ? new Date(date).toLocaleString() : "—");
export const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export function QuietEditor({
  value,
  onChange,
  workspace,
}: {
  value: QuietHours | null;
  onChange: (hours: QuietHours | null) => void;
  workspace?: boolean;
}) {
  const { t } = useT("automation");
  const [initial] = useState(() => ({ enabled: true, start: "22:00", end: "08:00", timezone: timezone() }));
  return (
    <View className="gap-2">
      <Text className="font-medium">{t("quiet")}</Text>
      <Options
        values={workspace ? ["off", "custom"] : ["inherit", "off", "custom"]}
        selected={value?.enabled ? "custom" : value || workspace ? "off" : "inherit"}
        onSelect={(choice) =>
          onChange(choice === "inherit" ? null : { ...(value ?? initial), enabled: choice === "custom" })
        }
      />
      {value?.enabled && (
        <>
          <Field label={t("start")} value={value.start} onChange={(start) => onChange({ ...value, start })} />
          <Field label={t("end")} value={value.end} onChange={(end) => onChange({ ...value, end })} />
          <Field
            label={t("timezone")}
            value={value.timezone}
            onChange={(timezone) => onChange({ ...value, timezone })}
          />
        </>
      )}
    </View>
  );
}
