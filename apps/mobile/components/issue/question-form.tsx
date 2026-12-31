import { Alert, Pressable, View, type TextInput } from "react-native";
import type { AgentQuestion, AgentQuestionAnswer, AgentQuestionItem, Attachment } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { editQuestionDraft, useQuestionDrafts } from "@/data/stores/question-drafts-store";
import type { QuestionSubmission } from "@/data/question";
import { Markdown } from "@/lib/markdown";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface Props {
  scope: string;
  question: AgentQuestion;
  attachments?: Attachment[];
  answer?: AgentQuestionAnswer | null;
  pending: boolean;
  error?: string;
  submit?: (submission: QuestionSubmission | "dismiss") => void;
  focus: (field: Pick<TextInput, "measureLayout"> | null) => void;
}

export function QuestionForm({ scope, question, attachments, answer, pending, error, submit, focus }: Props) {
  const { t } = useT("issues");
  const card = useQuestionDrafts(state => state.cards[scope]);
  const inputDraft = card?.input;
  const draft = inputDraft?.answers ?? [];
  const note = inputDraft?.note ?? "";
  const setNote = (text: string) => editQuestionDraft(scope, { answers: draft, note: text });
  const answers = draft.filter(a => a.option_ids.length || a.other?.trim()).map(a => ({
    question_id: a.question_id, option_ids: a.option_ids,
    ...(a.other?.trim() ? { other: a.other.trim() } : {}),
  }));
  const canSubmit = answers.length > 0 || !!note.trim();
  const tooLong = [note, ...answers.map(a => a.other ?? "")].some(text => Array.from(text.trim()).length > 2000);
  const update = (item: AgentQuestionItem, optionIds: string[], other?: string) => {
    const next = [
      ...draft.filter(a => a.question_id !== item.id),
      { question_id: item.id, option_ids: optionIds, other },
    ];
    editQuestionDraft(scope, { answers: next, note });
  };
  const input = (label: string, value: string, change: (text: string) => void) => (
    <TextField
      accessibilityLabel={label}
      placeholder={label}
      value={value}
      editable={!pending}
      multiline
      className="h-16 border-border bg-background py-2"
      onFocus={event => focus(event.currentTarget)}
      onBlur={() => focus(null)}
      onChangeText={change}
    />
  );
  return (
    <View className="gap-5">
      {question.text && <Markdown content={question.text} attachments={attachments} />}
      {question.questions.map(item => {
        const multiple = item.type === "multiple";
        const value = (submit ? draft : answer?.answers)?.find(a => a.question_id === item.id);
        const selected = value?.option_ids ?? [];
        return (
          <View key={item.id} className="gap-2">
            <Text className="text-base font-semibold">{item.title}</Text>
            {item.description && <Text className="text-sm text-muted-foreground">{item.description}</Text>}
            {submit && <Text className="text-xs text-muted-foreground">{t(multiple ? "question.multiple" : "question.single")}</Text>}
            {item.options.map(option => {
              const checked = selected.includes(option.id);
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole={multiple ? "checkbox" : "radio"}
                  accessibilityState={{ checked, disabled: pending || !submit }}
                  disabled={pending || !submit}
                  className={cn("min-h-12 flex-row items-center gap-3 rounded-lg border p-3",
                    checked ? "border-brand bg-brand/10" : "border-border bg-background")}
                  onPress={() => {
                    const ids = checked ? selected.filter(id => id !== option.id)
                      : multiple ? [...selected, option.id] : [option.id];
                    update(item, ids, multiple ? value?.other : undefined);
                  }}
                >
                  <View className={cn("size-5 items-center justify-center border", multiple ? "rounded" : "rounded-full",
                    checked ? "border-brand bg-brand" : "border-muted-foreground")}>
                    {checked && <Text className="text-sm font-bold text-brand-foreground">✓</Text>}
                  </View>
                  <View className="min-w-0 flex-1 gap-1">
                    <Text className="text-sm font-medium">{option.label}</Text>
                    {option.recommended && <Text className="text-xs font-medium text-brand">{t("question.recommended")}</Text>}
                    {option.description && <Text className="text-sm text-muted-foreground">{option.description}</Text>}
                  </View>
                </Pressable>
              );
            })}
            {submit && item.allow_other && input(t("question.other"), value?.other ?? "", text =>
              update(item, !multiple && text.trim() ? [] : selected, text))}
            {!submit && value?.other && <Text selectable>{value.other}</Text>}
            {answer && !value && <Text className="text-sm text-muted-foreground">{t("question.skipped")}</Text>}
          </View>
        );
      })}
      {answer?.note && <Text selectable>{answer.note}</Text>}
      {answer?.annotations?.map(({ quote, note }, index) => (
        <View key={index} className="gap-1">
          <Text selectable className="border-l-2 border-border pl-3 text-muted-foreground">{quote}</Text>
          <Markdown content={note} />
        </View>
      ))}
      {submit && (
        <View className="gap-3">
          {input(t("question.note"), note, setNote)}
          {answers.length < question.questions.length && canSubmit && (
            <Text className="text-sm text-muted-foreground">{t("question.partial")}</Text>
          )}
          {(tooLong || error) && (
            <Text accessibilityRole="alert" className="text-sm text-destructive">{tooLong ? t("question.limit") : error}</Text>
          )}
          <Button disabled={!canSubmit || pending || tooLong}
            onPress={() => submit({ answers, ...(note.trim() ? { note: note.trim() } : {}) })}>
            <Text>{card?.checking === "verifying" ? t("question.unconfirmed")
              : pending ? t("common:states.saving") : t("question.submit")}</Text>
          </Button>
          <Button variant="ghost" disabled={pending} onPress={() => Alert.alert(
            t("question.dismiss"), t("question.dismiss_hint"), [
              { text: t("common:actions.cancel"), style: "cancel" },
              { text: t("question.dismiss"), style: "destructive", onPress: () => submit("dismiss") },
            ],
          )}>
            <Text>{t("question.dismiss")}</Text>
          </Button>
        </View>
      )}
    </View>
  );
}
