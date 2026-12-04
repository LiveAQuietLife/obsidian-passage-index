// "About-only" passage groups. In every group but the note's own passage, the notes *about*
// the passage (their main passage covers it) are the way in: the notes that only cite it show
// up in that note's own pane anyway. So the group shows its about notes, and the rest fold into
// one line ("2 more notes cite it — show").
//
// foldGroup(notes, dimmed, { on, isMain, open }) → { shown, shownDimmed, folded, foldedDimmed }
//   notes:  the group's notes still listed (after hidden broad matches and dimmed rows);
//   dimmed: its dimmed rows (shown last, faded);
//   folded: how many are behind the "show" line (0 = no line), foldedDimmed of them dimmed.
// Nothing folds when the setting is off, for the main passage, when the group has no about
// note (it would look empty), when nothing else is there, or when the user clicked "show".
export function foldGroup(notes, dimmed, { on = true, isMain = false, open = false } = {}) {
  const about = notes.filter((n) => n.about);
  const rest = notes.length - about.length + dimmed.length;
  if (!on || isMain || open || !about.length || !rest) return { shown: notes, shownDimmed: dimmed, folded: 0, foldedDimmed: 0 };
  return { shown: about, shownDimmed: [], folded: rest, foldedDimmed: dimmed.length };
}

// "2 more notes cite it — show"; dimmed rows are counted apart: "2 more notes cite it (4 dimmed)",
// or "4 dimmed" when only dimmed rows are folded.
export function foldText(n, nDimmed = 0) {
  const live = n - nDimmed;
  const head = live ? `${live} more note${live > 1 ? "s" : ""} cite${live > 1 ? "" : "s"} it` : "";
  const dim = nDimmed ? `${nDimmed} dimmed` : "";
  return (head && dim ? `${head} (${dim})` : head || dim) + " — show";
}
