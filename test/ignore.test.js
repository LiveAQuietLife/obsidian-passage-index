// node test/ignore.test.js
const { ignoreMatcher } = require("../src/ignore");

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) pass++; else { fail++; console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};

// Living Text's list, 2026-12-10.
const lt = ignoreMatcher(["Bible/BSB/", "Bible/NET/", "Bible/LEB/", "prayers/", "Bible/Brenton/", "Bible/ASVBT/",
  "NotebookLM/Study of Revelation (export)/", "NotebookLM/Studies in Revelation (export)/"]);
eq("prayers folder", lt("prayers/2026-12-01 Psalm 119.md"), "prayers/");
eq("prayers subfolder", lt("prayers/2026/12/x.md"), "prayers/");
eq("not a sibling with a trailing slash", lt("prayers-old/x.md"), undefined);
eq("not a note elsewhere", lt("passages/66. Revelation/Revelation 4v2-3.md"), undefined);
eq("not a nested folder of the same name", lt("topics/prayers/x.md"), undefined);
eq("parentheses taken literally", lt("NotebookLM/Study of Revelation (export)/a.md"), "NotebookLM/Study of Revelation (export)/");
eq("case ignored, like Obsidian", lt("Prayers/x.md"), "prayers/");

const m = ignoreMatcher(["prayers", "/\\.excalidraw\\.md$/", "  ", "", "/(/", "/", "//", "a.b/", null, 7]);
eq("no slash: plain prefix, as in Obsidian", m("prayers-old/x.md"), "prayers");
eq("regex entry, matched anywhere", m("drawings/map.excalidraw.md"), "/\\.excalidraw\\.md$/");
eq("regex non-match", m("drawings/map.md"), undefined);
eq("bad regex skipped", m("(/x.md"), undefined);
eq("'/' is a prefix, not a regex", m("/x"), "/");
eq("'//' (length 2) is a prefix too", ignoreMatcher(["//"])("//x"), "//");
eq("dot is literal in a prefix", m("aXb/x.md"), undefined);
eq("dot prefix matches", m("a.b/x.md"), "a.b/");
eq("blank entries never match everything", ignoreMatcher(["", "  "])("x.md"), undefined);
eq("no list", ignoreMatcher(undefined)("x.md"), undefined);
eq("not an array", ignoreMatcher("prayers/")("prayers/x.md"), undefined);
eq("entry returned as written (spaces kept)", ignoreMatcher([" prayers/ "])("prayers/x.md"), " prayers/ ");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
