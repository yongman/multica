// The measured height is below the stack and above IME/safe-area padding.
export function chatLayout(height: number, tabHeight = 0) {
  const toolbarAndInput = 36 + 40 + 4; // actions, editable line, borders and bottom padding
  const chipRow = 32;
  // A comment can end in a 24dp paragraph, 12dp paragraph spacing and
  // 14dp of card padding/border. A 30dp user bubble tail can also have
  // a 34dp connection banner below it.
  const history = 72;
  const stackedHeight = toolbarAndInput + chipRow + history;
  const scrollTabs = tabHeight > 0 && height < tabHeight + stackedHeight;
  const available = scrollTabs ? height : height - tabHeight;
  let composer: "standard" | "compact" | "inline" | "singleRow" = "standard";
  if (available < toolbarAndInput + history) composer = "singleRow";
  else if (available < stackedHeight) composer = "inline";
  else if (available < 320) composer = "compact";
  // In standard mode the side chat notice sits outside the inner list.
  const historyHeight = composer === "standard" ? 96 : Math.max(0, Math.min(history, available - 32));
  return { scrollTabs, composer, historyHeight };
}
