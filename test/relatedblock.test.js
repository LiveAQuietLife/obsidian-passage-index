// Tests for src/related.js (the Related block at the top of a note).
// Run: node test/relatedblock.test.js
const { addRelatedLink, relatedBlocks, RELATED_HEAD } = require("../src/related");

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) pass++; else { fail++; console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const add = (t, l = "[[B]]") => addRelatedLink(t, l);
const BLOCK = "###### Related\n- [[B]]\n\n---\n";

eq("under the H1 title, with properties",
  add("---\ntype: passage\n---\n# Rev 1:7-8\n\nRevelation 1:7 text\n").text,
  "---\ntype: passage\n---\n# Rev 1:7-8\n\n" + BLOCK + "\nRevelation 1:7 text\n");
eq("no title: right after the properties",
  add("---\na: 1\n---\nSome text.\n").text, "---\na: 1\n---\n" + BLOCK + "\nSome text.\n");
eq("no properties, no title", add("Some text.").text, BLOCK + "\nSome text.");
eq("empty note", add("").text, BLOCK);
eq("title only", add("# T").text, "# T\n\n" + BLOCK);
eq("adds under an existing block (rule kept, not doubled)",
  add("# T\n\n###### Related\n- [[A]]\n\n---\n\nBody\n").text, "# T\n\n###### Related\n- [[A]]\n- [[B]]\n\n---\n\nBody\n");
eq("existing block without a rule gets one",
  add("# T\n\n###### Related\n- [[A]]\n\nBody\n").text, "# T\n\n###### Related\n- [[A]]\n- [[B]]\n\n---\n\nBody\n");
eq("empty Related heading followed by blank lines",
  add("# T\n\n###### Related\n\n\n\nText\n").text, "# T\n\n###### Related\n- [[B]]\n\n---\n\n\n\nText\n");
eq("existing H5 'Related:' block anywhere (no bullets there)",
  add("# T\nIntro\n##### RELATED:\n[[A]]\n## Next\n").text, "# T\nIntro\n##### RELATED:\n[[A]]\n- [[B]]\n\n---\n## Next\n");
eq("already there (bulleted)", add("# T\n\n###### Related\n- [[B]]\n").added, false);
eq("already there (no bullet)", add("# T\n\n###### Related\n[[B]]\n").added, false);
eq("'## Related' isn't the block (only H5/H6)",
  add("# T\n\nBody\n\n## Related\n[[X]]\n").text, "# T\n\n" + BLOCK + "\nBody\n\n## Related\n[[X]]\n");
eq("not inside a code fence",
  add("# T\n```\n###### Related\n```\n").text, "# T\n\n" + BLOCK + "\n```\n###### Related\n```\n");
eq("CRLF kept", add("# T\r\n\r\nBody\r\n").text, "# T\r\n\r\n###### Related\r\n- [[B]]\r\n\r\n---\r\n\r\nBody\r\n");
eq("heading test", ["###### Related", "##### Related:", "## Related", "###### Related notes"].map((s) => RELATED_HEAD.test(s)), [true, true, false, false]);
eq("blocks", relatedBlocks("---\nx: 1\n---\n# T\n\n###### Related\n- [[A]]\n- [[B]]\n\n---\n\nText".split("\n")), [{ start: 5, end: 7 }]);

console.log(`related block: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
