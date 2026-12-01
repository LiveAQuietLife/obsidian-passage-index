// Dimmed results, kept in notes (not in settings):
// - `pi-dim` in the note being read: a list of links. "[[Note|Revelation 1:1]]" dims Note under
//   that passage only; "[[Note]]" (no passage) dims it under every passage in this note.
//   Each value is a whole link, so Obsidian updates it when Note is renamed (the passage
//   rides along as the link's display text).
// - `pi-mute: true` in a note: that note is dimmed wherever it shows up, in every note's pane.

export const DIM_KEY = "pi-dim";
export const MUTE_KEY = "pi-mute";
// - `pi-dim-passages` in the note being read: passages dimmed in its pane ([Exod 20, Heb 3]; a
//   chapter covers its verses). Their groups fold into a "Dimmed" section at the end of the list.
export const PDIM_KEY = "pi-dim-passages";

// "[[Note|Revelation 1:1]]" -> { link: "Note", label: "Revelation 1:1" }; "[[Note]]" -> label "".
// Anything that isn't one whole link is null (left alone).
export function parseDimEntry(s) {
  const m = /^\s*\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]\s*$/.exec(String(s ?? ""));
  if (!m) return null;
  return { link: m[1].trim(), label: (m[2] || "").trim() };
}

export function dimEntry(linktext, label) {
  return label ? `[[${linktext}|${label}]]` : `[[${linktext}]]`;
}

// The property's values as a list of strings (a single value or a list).
export function dimList(v) {
  return (v == null ? [] : Array.isArray(v) ? v : [v]).filter((x) => x != null).map(String);
}

// Is a pi-mute value on? true, "true", "yes", 1.
export function isMuteOn(v) {
  return v === true || v === 1 || /^(true|yes|1)$/i.test(String(v ?? "").trim());
}
