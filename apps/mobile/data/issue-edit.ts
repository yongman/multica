import type { Issue, Label, UpdateIssueRequest } from "@multica/core/types";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * Mobile keeps text edits last-write-wins until it has a conflict comparison
 * flow. Sending title_base/description_base without that recovery UI would
 * turn a real 409 into an unrecoverable retry loop for the in-memory draft.
 */
export function buildIssueTextUpdate(
  title: string,
  description: string,
): UpdateIssueRequest {
  return {
    title: title.trim(),
    description: description.trim(),
  };
}

export type IssueLabelEdit = { label: Label } | { labelId: string };

// Status updates retain the labels array. A server label snapshot replaces it
// and supersedes all local edits to that array, even if its contents match.
const pendingLabels = new WeakMap<Label[], {
  original: Label[] | undefined;
  edits: IssueLabelEdit[];
}>();

export function hasPendingLabels(labels: Label[] | undefined) {
  return labels !== undefined && pendingLabels.has(labels);
}

function applyLabelEdit(labels: Label[], edit: IssueLabelEdit) {
  if ("labelId" in edit) return labels.filter((label) => label.id !== edit.labelId);
  return labels.some((label) => label.id === edit.label.id) ? labels : [...labels, edit.label];
}

export function updateIssueLabels(
  qc: QueryClient,
  key: QueryKey,
  edit: IssueLabelEdit,
  action: "apply" | "rollback",
) {
  const issue = qc.getQueryData<Issue>(key);
  if (!issue) return;
  const pending = issue.labels && pendingLabels.get(issue.labels);
  if (action === "rollback" && !pending?.edits.includes(edit)) return;

  const { original, edits } = pending ?? { original: issue.labels, edits: [] };
  const remaining = action === "apply"
    ? [...edits, edit]
    : edits.filter((other) => other !== edit);
  const labels = remaining.length ? remaining.reduce(applyLabelEdit, original ?? []) : original;
  const stored = qc.setQueryData<Issue>(key, { ...issue, labels });
  // Structural sharing can produce a different array from the one we wrote.
  if (stored?.labels && stored.labels !== original && remaining.length) {
    pendingLabels.set(stored.labels, { original, edits: remaining });
  }
}
