// Passage Index: the note's Related block (user's convention, 2026-11-28):
//
//   # Revelation 1:7-8
//
//   ###### Related
//   - [[Rider on the Clouds Motif]]
//   - [[Zechariah 12v10]]
//
//   ---
//
// One link per line (a list item) under an H6 (or H5) heading named "Related" (a trailing ":"
// is fine), near the top: under the note's H1 title, or right after the properties when there's
// no title. The pane shows the heading in small caps. The block holds relationships, not
// citations, so the index doesn't read references in it (relatedBlocks).
// No Obsidian dependencies, so it can be tested.

const RELATED_HEAD = /^#{5,6}\s+related:?\s*#*\s*$/i;
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/; // a horizontal rule

// The Related blocks of a note: [{ start, end }] line ranges (heading to last line), outside
// frontmatter and code fences. A block runs to the first blank line or heading.
function relatedBlocks(lines) {
  let body = 0;
  if (lines[0] === "---") { const e = lines.indexOf("---", 1); if (e > 0) body = e + 1; }
  const out = [];
  let fence = false;
  for (let i = body; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fence = !fence; continue; }
    if (fence || !RELATED_HEAD.test(lines[i].trim())) continue;
    let end = i;
    for (let j = i + 1; j < lines.length && lines[j].trim() && !/^#{1,6}\s/.test(lines[j]); j++) end = j;
    out.push({ start: i, end });
    i = end;
  }
  return out;
}

// Adds `link` (e.g. "[[Zechariah 12v10]]") to the note's Related block as "- [[…]]", making the
// block if there isn't one. Returns { text, added }; added is false when the block already has
// the link (with or without a bullet). Keeps the note's line endings.
function addRelatedLink(text, link, heading = "###### Related") {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const item = `- ${link}`;
  const bare = (l) => l.trim().replace(/^[-*+]\s+/, "");

  const blocks = relatedBlocks(lines);
  if (blocks.length) {
    const { start, end } = blocks[0];
    if (lines.slice(start + 1, end + 1).some((l) => bare(l) === link)) return { text, added: false };
    lines.splice(end + 1, 0, item);
    // The block ends with a line (---) a blank line below the links; add it if it's missing.
    let next = end + 2;
    while (next < lines.length && !lines[next].trim()) next++;
    if (next >= lines.length || !RULE.test(lines[next])) lines.splice(end + 2, 0, "", "---");
    return { text: lines.join(nl), added: true };
  }

  // A new block: under the H1 title if the body starts with one, otherwise first in the body.
  // A blank line, then a horizontal rule (---), separates it from the rest of the note.
  let body = 0;
  if (lines[0] === "---") { const e = lines.indexOf("---", 1); if (e > 0) body = e + 1; }
  let at = body;
  while (at < lines.length && !lines[at].trim()) at++;
  const block = [heading, item, "", "---"];
  if (at < lines.length && /^#\s/.test(lines[at])) {
    const after = at + 1;
    let next = after;
    while (next < lines.length && !lines[next].trim()) next++;
    const rest = lines.slice(next);
    const out = [...lines.slice(0, after), "", ...block, ...(rest.length ? ["", ...rest] : [""])];
    return { text: out.join(nl), added: true };
  }
  const rest = lines.slice(at);
  const out = [...lines.slice(0, body), ...block, ...(rest.length && rest.some((l) => l.trim()) ? ["", ...rest] : [""])];
  return { text: out.join(nl), added: true };
}

export { addRelatedLink, relatedBlocks, RELATED_HEAD };
