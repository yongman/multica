// The measured height is below the stack and above IME/safe-area padding.
export function chatLayout(height: number, tabHeight = 0) {
  const toolbarAndInput = 36 + 40 + 4; // actions, editable line, borders and bottom padding
  const chipRow = 32;
  const history = 32;
  const stackedHeight = toolbarAndInput + chipRow + history;
  const scrollTabs = tabHeight > 0 && height < tabHeight + stackedHeight;
  const available = scrollTabs ? height : height - tabHeight;
  // Below two rows, keep the editor and actions side by side. The input
  // remains multiline and scrolls internally, as does the chip strip.
  const singleRow = available < toolbarAndInput + 20;
  let composer: "standard" | "compact" | "inline" | "singleRow" = "standard";
  if (singleRow) composer = "singleRow";
  else if (available < stackedHeight) composer = "inline";
  else if (available < 320) composer = "compact";
  const minimum = singleRow ? 44 : toolbarAndInput;
  return {
    scrollTabs,
    composer,
    historyHeight: composer === "standard" ? 48 : Math.max(0, Math.min(history, available - minimum)),
  };
}
