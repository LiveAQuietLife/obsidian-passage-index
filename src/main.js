// Passage Index — Obsidian plugin entry point.
import { Plugin, ItemView, PluginSettingTab, Setting, TFile, TFolder, MarkdownView, Menu, Modal, MarkdownRenderChild, Notice, setIcon, requestUrl, normalizePath, editorLivePreviewField, AbstractInputSuggest, getLinkpath } from "obsidian";
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { createReader, format } from "./reader.js";
import { PassageIndex, sortTopics, INTERTEXT_HEADINGS, intertextLine, addIntertextLine } from "./passage-index.js";
import { passageText, trimBible, sectionOf, translationInfo, downloadUrl, TRANSLATIONS, LICENSES, hasBook, suggestTranslation } from "./bible.js";
import { BOOKS } from "./books.js";
import { coverage, alsoCited, verseStar, marks, level } from "./coverage.js";
import { planBible, DEFAULT_OPTIONS as WIZARD_DEFAULTS } from "./wizard.js";
import { addRelatedLink, RELATED_HEAD } from "./related.js";
import { DIM_KEY, MUTE_KEY, PDIM_KEY, parseDimEntry, dimEntry, dimList, isMuteOn } from "./dim.js";
import { foldGroup, foldText } from "./fold.js";
import { ignoreMatcher } from "./ignore.js";

// Verse numbers in Bible chapter notes, Live Preview. The notes keep "###### 3" lines (so
// [[Genesis 1#3]] links work); in a note whose frontmatter has `bible-chapter`, PI hides each
// such line (unless the cursor is on it) and draws a small "3" at the start of the verse's
// first line instead. Themes can't restyle it into a heading bar, because it isn't one.
class VerseNumber extends WidgetType {
  constructor(n) { super(); this.n = n; }
  eq(other) { return other.n === this.n; }
  toDOM() { const s = document.createElement("span"); s.className = "pi-vnum"; s.textContent = this.n; return s; }
}
const verseHeadLine = Decoration.line({ class: "pi-verse-head" });
const hideText = Decoration.replace({});
function verseNumberExtension(plugin) {
  const build = (view) => {
    const style = plugin.settings.verseNumbers;
    if (style !== "margin" && style !== "inline") return Decoration.none;
    if (editorLivePreviewField && !view.state.field(editorLivePreviewField, false)) return Decoration.none; // source mode
    const doc = view.state.doc;
    if (!/^---\r?\n[\s\S]*?bible-chapter[\s\S]*?\r?\n---/.test(doc.sliceString(0, Math.min(doc.length, 1000)))) return Decoration.none;
    const sel = view.state.selection.main;
    const ranges = [];
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = doc.lineAt(pos);
        const m = /^###### (\d+)\s*$/.exec(line.text);
        if (m && line.number < doc.lines && !(sel.from <= line.to && sel.to >= line.from)) {
          const next = doc.line(line.number + 1);
          ranges.push(verseHeadLine.range(line.from));
          if (line.to > line.from) ranges.push(hideText.range(line.from, line.to));
          ranges.push(Decoration.widget({ widget: new VerseNumber(m[1]), side: -1 }).range(next.from));
        }
        pos = line.to + 1;
      }
    }
    return Decoration.set(ranges, true);
  };
  return ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view); }
    update(u) { if (u.docChanged || u.viewportChanged || u.selectionSet || u.transactions.some((t) => t.reconfigured)) this.decorations = build(u.view); }
  }, { decorations: (v) => v.decorations });
}
// The Related block's heading ("###### Related", H5 or H6) gets class pi-related-head, so
// styles.css can show it in small caps without restyling every H6.
const relatedHeadLine = Decoration.line({ class: "pi-related-head" });
function relatedHeadExtension() {
  const build = (view) => {
    const ranges = [];
    const doc = view.state.doc;
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = doc.lineAt(pos);
        if (RELATED_HEAD.test(line.text.trim())) ranges.push(relatedHeadLine.range(line.from));
        pos = line.to + 1;
      }
    }
    return Decoration.set(ranges, true);
  };
  return ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view); }
    update(u) { if (u.docChanged || u.viewportChanged) this.decorations = build(u.view); }
  }, { decorations: (v) => v.decorations });
}
const BOOK_NAME =Object.fromEntries(BOOKS.map((b) => [b[0], b[1]]));
const VALID_ID = /^[A-Za-z0-9_-]+$/; // translation ids become file names
// Today in the user's own time zone (toISOString would give the UTC date, a day ahead in the evening).
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// The translation list as a grouped <select>: optgroups by group, "✓" on downloaded ones,
// and an "Other" entry that takes any API id.
function fillTranslationSelect(selectEl, has, current) {
  const known = TRANSLATIONS.some((t) => t.id === current);
  let group = "", parent = selectEl;
  for (const t of TRANSLATIONS) {
    if (t.group !== group) { group = t.group; parent = selectEl.createEl("optgroup", { attr: { label: group } }); }
    parent.createEl("option", { value: t.id, text: `${t.short} — ${t.name}${has(t.id) ? "  ✓" : ""}` });
  }
  selectEl.createEl("option", { value: "__other", text: known || !current ? "Other (enter an id)…" : `Other: ${current}${has(current) ? "  ✓" : ""}` });
  selectEl.value = known ? current : "__other";
}

const VIEW_TYPE = "passage-index-pane";
const GAPS_PAGE = 200; // Gaps tab rows drawn at a time
const lo = (r) => r.c1 * 1000 + (r.v1 ?? 0);
const hi = (r) => r.c2 * 1000 + (r.v2 ?? 999);
const covers = (outer, r) => outer.book === r.book && lo(outer) <= lo(r) && hi(r) <= hi(outer);
const DEFAULTS = {
  excludedFolders: [],
  // Also skip what Obsidian's own "Excluded files" list (Files and links) matches (ignore.js).
  obsidianExcluded: true,
  flashSeconds: 3, ignorePhrases: [], hideBroad: true, hideChapter: true, broadChapters: 2,
  // A topic note: frontmatter `topicProperty` has one of `topicValues`, or the note is in one of `topicFolders`.
  topicProperty: "type", topicValues: ["topic"], topicFolders: [],
  // Hub notes (a book's index): left out of the verse star, since they gather other notes' references.
  hubProperty: "type", hubValues: ["index", "book"],
  // Frontmatter property listing references a note cites only in passing (pi-ignore: [Acts 11:28]).
  ignoreProperty: "pi-ignore",
  // Frontmatter properties giving a note's main passage when its name has none (comma-separated;
  // the first one a note has wins), e.g. "passage, ref".
  passageProperty: "passage",
  // Index tab: show the Intertexts and Topics sections above the passage groups.
  showIntertexts: true, showTopics: true,
  // Index tab: in groups other than the note's own passage, list only the notes about that
  // passage; the others fold into "N more notes cite it — show" (fold.js).
  aboutOnly: true,
  // Headings that start a note's Intertexts section (any level; case ignored).
  intertextHeadings: [...INTERTEXT_HEADINGS],
  // Verse pop-up: Ctrl + hover a passage label. The text comes from a translation downloaded
  // into the plugin folder (bibles/<id>.json).
  versePopup: true, bibleTranslation: "BSB", closeOnCtrlRelease: false,
  // Bibles the wizard has written into the vault: [{ id, short, name, base, chapters, options, created }].
  bibles: [],
  // Add wizard Bible folders to Obsidian's "Excluded files" (Files and links), so search isn't
  // flooded with verses. searchHidden lists the entries PI added, so it only removes its own.
  hideBiblesFromSearch: true, searchHidden: [],
  // How verse numbers look in wizard chapter notes: "heading" (theme decides), "margin", "inline".
  verseNumbers: "margin",
  // Open wizard Bible notes (chapter, book, index) in reading view.
  bibleReadingView: true,
  // "Open in…" targets (see OPEN_IN) and an optional version per target (blank = its default).
  openIn: { logos: true, biblegateway: false, blb: false, step: false },
  openInVersion: {},
  // Group the pane's passages by section, using this downloaded translation's headings ("" = off).
  sectionsFrom: "",
  // The pane's last tab: "index" or "map".
  paneTab: "index",
  // Rabbit trails: passages saved to come back to, one line each in this note. The pane shows
  // them again in notes that touch the passage. The note is made on the first save.
  rabbitTrails: "Rabbit trails.md",
  // The Rabbit trails tab's order: "newest" (first) or "bible".
  rabbitOrder: "newest",
  // The Gaps tab's order: "cited" (most notes first) or "bible".
  gapsOrder: "cited",
};

// "Open in…": a passage in an outside Bible tool. Logos goes through ref.ly, which opens the
// Logos app when it's installed and the Logos website when not. Only the Bible's 66 books.
const plainRef = (r) => {
  let s = `${r.bookName} ${r.c1}`;
  if (r.v1 != null) s += `:${r.v1}`;
  if (r.c2 !== r.c1) s += `-${r.c2}${r.v2 != null ? `:${r.v2}` : ""}`;
  else if (r.v2 != null && r.v2 !== r.v1) s += `-${r.v2}`;
  return s;
};
const OPEN_IN = [
  { id: "logos", name: "Logos", url: (r, v) => {
    let s = `${r.bookName.replace(/\s+/g, "")}${r.c1}`;
    if (r.v1 != null) s += `.${r.v1}`;
    if (r.c2 !== r.c1) s += `-${r.c2}${r.v2 != null ? `.${r.v2}` : ""}`;
    else if (r.v2 != null && r.v2 !== r.v1) s += `-${r.v2}`;
    return `https://ref.ly/${s}${v ? `;${v.toLowerCase()}` : ""}`;
  } },
  { id: "biblegateway", name: "Bible Gateway", url: (r, v) =>
    `https://www.biblegateway.com/passage/?search=${encodeURIComponent(plainRef(r))}${v ? `&version=${encodeURIComponent(v)}` : ""}` },
  { id: "blb", name: "Blue Letter Bible", url: (r, v) =>
    `https://www.blueletterbible.org/search/preSearch.cfm?Criteria=${encodeURIComponent(plainRef(r))}${v ? `&t=${encodeURIComponent(v)}` : ""}` },
  { id: "step", name: "STEP Bible", url: (r, v) =>
    `https://www.stepbible.org/?q=${v ? `version=${encodeURIComponent(v)}|` : ""}reference=${encodeURIComponent(plainRef(r))}` },
];
function addOpenIn(menu, plugin, ref) {
  if (!ref || ref.book > 66) return false;
  const s = plugin.settings;
  const on = OPEN_IN.filter((t) => s.openIn?.[t.id]);
  for (const t of on) {
    menu.addItem((i) => i.setTitle(`Open in ${t.name}`).setIcon("external-link")
      .onClick(() => window.open(t.url(ref, (s.openInVersion?.[t.id] || "").trim()))));
  }
  return on.length > 0;
}

// Temporary highlight of the reference after opening a result.
const flashEffect = StateEffect.define();
const flashMark = Decoration.mark({ class: "pi-flash" });
const flashField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(flashEffect)) deco = e.value ? Decoration.set([flashMark.range(e.value.from, e.value.to)]) : Decoration.none;
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

class PassageIndexPlugin extends Plugin {
  async onload() {
    // A deep copy, so changing a setting's list (e.g. the wizard adding an excluded folder)
    // never changes DEFAULTS.
    this.settings = Object.assign(structuredClone(DEFAULTS), await this.loadData());
    this.reader = createReader();
    this.index = new PassageIndex(this.reader, this.settings);
    this.ready = false;
    this.pending = new Map();
    // Every window's <body>, so a settings change and unloading reach pop-outs (bug 6). Made
    // here, before onLayoutReady: when the plugin is turned on in a running Obsidian (update,
    // reload) that callback runs at once (0.6.3 failed there and never built the index).
    this.verseBodies = new Set([document.body]);

    this.registerView(VIEW_TYPE, (leaf) => new PassagePane(leaf, this));
    this.registerView(STAR_VIEW, (leaf) => new StarView(leaf, this));
    this.registerEditorExtension(flashField);
    this.registerEditorExtension(relatedHeadExtension());
    this.registerMarkdownPostProcessor((el) => {
      for (const h of el.querySelectorAll("h5, h6")) if (/^related:?$/i.test(h.textContent.trim())) h.addClass("pi-related-head");
    });
    // Kept in an array so a settings change can swap it and refresh open editors.
    this.verseExt = [verseNumberExtension(this)];
    this.registerEditorExtension(this.verseExt);
    // Hover previews use Obsidian's Page Preview. Ctrl (Cmd) is needed by default since 0.4.0,
    // as for the verse pop-up, so a plain point can show the tags' tooltips; this can be changed
    // under Settings → Page preview → Passage Index (a user's own choice there is kept).
    this.registerHoverLinkSource(VIEW_TYPE, { display: "Passage Index", defaultMod: true });
    this.addRibbonIcon("book-open-text", "Open Passage Index", () => this.activateView());
    this.addCommand({ id: "open-pane", name: "Open pane", callback: () => this.activateView() });
    this.addCommand({ id: "open-connections", name: "Open connections", callback: () => this.openStarHere() });
    this.addCommand({ id: "set-main-passage", name: "Set main passage of this note…", checkCallback: (checking) => {
      const f = this.app.workspace.getActiveFile();
      if (!f || f.extension !== "md") return false;
      if (!checking) this.setMainPassage(f);
      return true;
    } });
    this.addCommand({ id: "rebuild-index", name: "Rebuild index", callback: () => this.buildIndex() });
    this.addCommand({ id: "back", name: "Back (to the note before, in any tab)", callback: () => this.historyGo(-1) });
    this.addCommand({ id: "forward", name: "Forward", callback: () => this.historyGo(1) });
    // Coverage map in a note: a live `pi-map` code block naming a book.
    this.mapBlocks = new Set();
    this.registerMarkdownCodeBlockProcessor("pi-map", (source, el, ctx) => ctx.addChild(new MapBlock(el, this, source, ctx.sourcePath)));
    this.addCommand({
      id: "insert-coverage-map", name: "Insert coverage map",
      editorCallback: (editor, info) => {
        const main = info?.file ? this.index.files.get(info.file.path)?.main?.find((r) => r.book <= 66) : null;
        const book = main ? BOOK_NAME[main.book] : "Genesis";
        const pre = editor.getLine(editor.getCursor().line).trim() ? "\n\n" : "";
        const fence = "```";
        editor.replaceSelection(`${pre}${fence}pi-map\n${book}\n${fence}\n`);
      },
    });
    this.addCommand({
      id: "toggle-ignore", name: "Ignore (or stop ignoring) the reference at the cursor in this note",
      editorCallback: (editor, info) => {
        const t = this.ignoreTargets(editor, info?.file);
        if (!t) { new Notice("Passage Index: no reference at the cursor."); return; }
        if (t.add.length) this.setIgnored(t.file, t.add, true); else this.setIgnored(t.file, t.remove, false);
      },
    });
    this.addCommand({
      id: "add-intertext", name: "Add intertext…",
      editorCallback: (editor, info) => {
        if (!(info?.file instanceof TFile)) return;
        const t = this.ignoreTargets(editor, info.file);
        this.addIntertext(info.file, t ? [...t.add, ...t.remove][0] : null);
      },
    });
    // Right-click a reference (or select one or more) to add it to, or remove it from, the note's ignore property.
    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, info) => {
      const t = this.ignoreTargets(editor, info?.file);
      // Add intertext… : on a reference (prefilled with it), or anywhere in a note with a main passage.
      const at = t && [...t.add, ...t.remove][0];
      if (at || (info?.file instanceof TFile && this.index.files.get(info.file.path)?.main?.length)) {
        menu.addItem((i) => i.setTitle(at ? `Passage Index: add ${format(at)} as an intertext…` : "Passage Index: add an intertext…")
          .setIcon("arrow-right-left").onClick(() => this.addIntertext(info.file, at || null)));
      }
      if (!t) return;
      const list = (rs) => rs.map(format).join(", ");
      if (t.add.length) menu.addItem((i) => i.setTitle(`Passage Index: ignore ${list(t.add)} in this note`).setIcon("eye-off")
        .onClick(() => this.setIgnored(t.file, t.add, true)));
      if (t.remove.length) menu.addItem((i) => i.setTitle(`Passage Index: stop ignoring ${list(t.remove)}`).setIcon("eye")
        .onClick(() => this.setIgnored(t.file, t.remove, false)));
    }));
    this.settingTab = new PassageIndexSettings(this.app, this);
    this.addSettingTab(this.settingTab);

    this.app.workspace.onLayoutReady(() => {
      // Listen for changes first, so a slow or failed build never leaves the index frozen.
      this.registerEvent(this.app.vault.on("modify", (f) => this.queue(f)));
      this.registerEvent(this.app.vault.on("create", (f) => this.queue(f)));
      this.registerEvent(this.app.metadataCache.on("changed", (f) => this.queue(f)));
      this.registerEvent(this.app.vault.on("delete", (f) => { this.index.remove(f.path); this.refreshViews(); }));
      this.registerEvent(this.app.vault.on("rename", (f, oldPath) => {
        this.index.remove(oldPath);
        this.queue(f);
        if (this.history) this.history.list = this.history.list.map((p) => (p === oldPath ? f.path : p));
        if (this.rabbitPath() === oldPath) { this.settings.rabbitTrails = f.path; this.saveSettings(); }
      }));
      // Obsidian's Excluded files (an undocumented event, Obsidian 1.x; harmless if never fired).
      this.registerEvent(this.app.vault.on("config-changed", (key) => { if (key === "userIgnoreFilters") this.ignoreFiltersChanged(); }));
      this.buildIndex();
      this.syncSearchExclusions().catch((e) => console.warn("Passage Index: couldn't update Excluded files:", e));
      // Pop-out windows restored with the layout (opened before window-open was heard). Last,
      // and guarded, so nothing here can stop the index from being built.
      try {
        this.app.workspace.iterateAllLeaves((leaf) => { const b = leaf.view?.containerEl?.doc?.body; if (b) this.verseBodies.add(b); });
        this.applyVerseStyle();
      } catch (e) { console.warn("Passage Index: couldn't style pop-out windows:", e); }
    });
    // Every note opened (from the pane, a link, a tab) goes on the Back/Forward list. Before
    // the refresh, so the arrows are right when the pane redraws.
    this.registerEvent(this.app.workspace.on("file-open", (file) => this.historyAdd(file)));
    this.registerEvent(this.app.workspace.on("file-open", () => this.refreshViews()));
    // Verse-number style for wizard chapter notes, as a class on <body> (styles.css), also in
    // pop-out windows (verseBodies, above).
    this.applyVerseStyle();
    this.registerEvent(this.app.workspace.on("window-open", (_w, win) => { this.verseBodies.add(win.document.body); this.applyVerseStyle(); }));
    this.registerEvent(this.app.workspace.on("window-close", (_w, win) => this.verseBodies.delete(win.document.body)));
    // Wizard Bible notes open in reading view (setting). Only when a note is opened, so
    // switching to editing yourself sticks until you open another chapter.
    this.registerEvent(this.app.workspace.on("file-open", (file) => this.openBibleInReading(file)));
  }

  openBibleInReading(file) {
    if (!this.settings.bibleReadingView || !(file instanceof TFile)) return;
    const cls = this.app.metadataCache.getFileCache(file)?.frontmatter?.cssclasses;
    const list = Array.isArray(cls) ? cls : cls ? String(cls).split(/[\s,]+/) : [];
    if (!list.some((c) => c === "bible-chapter" || c === "bible-book" || c === "bible-index")) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file !== file || view.getMode() === "preview") return;
    const st = view.leaf.getViewState();
    view.leaf.setViewState({ ...st, state: { ...st.state, mode: "preview" } });
  }

  // "margin" / "inline" add body.pi-verses-margin / body.pi-verses-inline; "heading" adds
  // nothing, leaving verse headings to the theme. A theme can target these classes too.
  applyVerseStyle() {
    const v = this.settings.verseNumbers;
    for (const body of this.verseBodies) {
      body.toggleClass("pi-verses-margin", v === "margin");
      body.toggleClass("pi-verses-inline", v === "inline");
    }
  }

  onunload() {
    for (const body of this.verseBodies || []) body.removeClass("pi-verses-margin", "pi-verses-inline");
    for (const t of this.pending.values()) window.clearTimeout(t);
    window.clearTimeout(this.ignoreTimer);
    window.clearTimeout(this.flashTimer);
    // Stop a build still running (it checks buildGen before each note).
    this.buildGen = (this.buildGen || 0) + 1;
    // An open wizard belongs to this copy of the plugin; after a reload its settings would be
    // stale (2026-10-30: a Bible written during a reload was dropped from the list). Close it.
    this.openWizard?.close();
  }

  isExcluded(path) {
    return !!this.excludedBy(path);
  }

  // Why a path isn't indexed: { entry, obsidian } with the entry as written (an excluded folder,
  // or with obsidian: true an entry of Obsidian's Excluded files), or undefined. The
  // rabbit-trails note is always read, wherever it is (it's chosen in settings; e.g. a support folder).
  excludedBy(path) {
    if (path === this.rabbitPath()) return undefined;
    const own = this.ownExcludedBy(path);
    if (own) return { entry: own, obsidian: false };
    const ob = this.settings.obsidianExcluded ? this.obsidianIgnore()(path) : undefined;
    return ob ? { entry: ob, obsidian: true } : undefined;
  }

  // The folder in Passage Index's own Excluded folders that a path is in, or undefined.
  ownExcludedBy(path) {
    return this.settings.excludedFolders.find((f) => f && (path === f || path.startsWith(f.replace(/\/$/, "") + "/")));
  }

  // A matcher for Obsidian's Excluded files, rebuilt only when that list changes.
  obsidianIgnore() {
    const filters = typeof this.app.vault.getConfig === "function" ? this.app.vault.getConfig("userIgnoreFilters") : undefined;
    const key = JSON.stringify(filters ?? null);
    if (this.ignoreKey !== key) { this.ignoreKey = key; this.ignoreTest = ignoreMatcher(filters); }
    return this.ignoreTest;
  }

  // Obsidian's Excluded files changed (by the user, or by "Keep Bibles out of search"): after a
  // pause, drop the notes now excluded and read the ones no longer excluded. No full rebuild.
  ignoreFiltersChanged() {
    if (!this.settings.obsidianExcluded) return;
    window.clearTimeout(this.ignoreTimer);
    this.ignoreTimer = window.setTimeout(() => this.reconcileExcluded(), 2000);
  }
  async reconcileExcluded() {
    if (!this.ready) { this.ignoreFiltersChanged(); return; } // a build is running; try again after it
    let dropped = 0, added = 0;
    for (const f of this.app.vault.getMarkdownFiles()) {
      const out = this.isExcluded(f.path), has = this.index.files.has(f.path);
      if (out && has) { this.index.remove(f.path); dropped++; }
      else if (!out && !has) {
        try { await this.indexFile(f); added++; } catch (e) { console.warn(`Passage Index: couldn't index ${f.path}:`, e); }
      }
    }
    if (!dropped && !added) return;
    this.refreshViews();
    const parts = [dropped && `${plural(dropped, "note")} left out`, added && `${plural(added, "note")} added`].filter(Boolean);
    new Notice(`Passage Index: Obsidian's Excluded files changed, ${parts.join(", ")}.`, 5000);
  }

  // Open Passage Index's settings at one of its tabs ("index", "verse", …).
  openSettings(tab) {
    if (this.settingTab) this.settingTab.tab = tab;
    this.app.setting?.open?.();
    this.app.setting?.openTabById?.(this.manifest.id);
  }

  // Read live from Obsidian's metadata cache, so changing the setting needs no rebuild.
  // Matching ignores case and a leading "#", so `tags: [topic]` works with property "tags".
  isTopic(path) {
    const s = this.settings;
    const inFolder = (s.topicFolders || []).some((f) => f && path.startsWith(f.replace(/\/$/, "") + "/"));
    if (inFolder) return true;
    return this.hasProperty(path, s.topicProperty, s.topicValues);
  }

  // A hub note (e.g. `type: index`), left out of the verse star.
  isHub(path) { return this.hasProperty(path, this.settings.hubProperty, this.settings.hubValues); }
  hubKey() { return `${this.settings.hubProperty}=${(this.settings.hubValues || []).join(",")}`; }

  // Whether frontmatter `key` has one of `values` (case and a leading "#" ignored).
  hasProperty(path, key, values) {
    key = (key || "").trim();
    const want = (values || []).map((v) => v.trim().replace(/^#/, "").toLowerCase()).filter(Boolean);
    if (!key || !want.length) return false;
    const f = this.app.vault.getAbstractFileByPath(path);
    const v = f instanceof TFile ? this.app.metadataCache.getFileCache(f)?.frontmatter?.[key] : undefined;
    if (v == null) return false;
    return (Array.isArray(v) ? v : String(v).split(",")).some((x) => x != null && want.includes(String(x).trim().replace(/^#/, "").toLowerCase()));
  }

  async indexFile(file) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    if (this.isExcluded(file.path)) { this.index.remove(file.path); return; }
    const text = await this.app.vault.cachedRead(file);
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const ignoreKey = (this.settings.ignoreProperty || "").trim();
    this.index.setFile(file.path, text, file.basename, this.mainPassageValue(fm), ignoreKey ? fm?.[ignoreKey] : undefined);
  }

  // The main-passage property names (setting passageProperty), and a note's value: the first
  // of them it has (undefined if none).
  passageKeys() {
    const keys = (this.settings.passageProperty || "").split(",").map((s) => s.trim()).filter(Boolean);
    return keys.length ? keys : ["passage"];
  }
  mainPassageValue(fm) {
    for (const k of this.passageKeys()) if (fm?.[k] != null && String(fm[k]).trim()) return fm[k];
    return undefined;
  }

  // "Set main passage…": suggest the passage the note cites most (then the first it cites).
  setMainPassage(file) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const refs = (this.index.files.get(file.path)?.refs || []).filter((r) => r.line >= 0);
    const verses = refs.filter((r) => r.v1 != null);
    const count = new Map();
    for (const r of verses.length ? verses : refs) count.set(format(r), (count.get(format(r)) || 0) + 1);
    const best = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    new MainPassageModal(this.app, this, file, best).open();
  }

  // The note's ignore property, parsed into ranges (read live from the metadata cache).
  ignoredRanges(file) {
    const key = (this.settings.ignoreProperty || "").trim();
    const v = key ? this.app.metadataCache.getFileCache(file)?.frontmatter?.[key] : undefined;
    return (v == null ? [] : (Array.isArray(v) ? v : [v])).flatMap((o) => (o == null ? [] : this.reader.parse(String(o))));
  }

  // References under the cursor, or overlapping the selection, read the way the index reads
  // them (so link targets and "Not references" phrases are skipped). The note's own main
  // passage is never offered. Returns { file, add, remove } or null.
  ignoreTargets(editor, file) {
    if (!(file instanceof TFile) || file.extension !== "md" || !editor) return null;
    const from = editor.posToOffset(editor.getCursor("from")), to = editor.posToOffset(editor.getCursor("to"));
    const main = this.index.files.get(file.path)?.main || [];
    const refs = [];
    for (const r of this.reader.parse(this.index.mask(editor.getValue()))) {
      const hit = from === to ? r.start <= from && from <= r.end : r.start < to && r.end > from;
      if (!hit || main.some((m) => covers(m, r))) continue;
      if (!refs.some((x) => format(x) === format(r))) refs.push(r);
    }
    if (!refs.length) return null;
    const ign = this.ignoredRanges(file);
    const isIgnored = (r) => ign.some((i) => covers(i, r));
    return { file, add: refs.filter((r) => !isIgnored(r)), remove: refs.filter(isIgnored) };
  }

  // Add references to (on) or remove them from (off) the note's ignore property. Removing a
  // reference removes every entry that covers it (e.g. a whole-chapter "Acts 11").
  async setIgnored(file, refs, on) {
    const key = (this.settings.ignoreProperty || "").trim();
    if (!key) { new Notice("Passage Index: set an Ignore property in settings first."); return; }
    const entryCovers = (x, r) => this.reader.parse(String(x)).some((i) => covers(i, r));
    let removed = [];
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      let list = (fm[key] == null ? [] : (Array.isArray(fm[key]) ? fm[key] : [fm[key]])).filter((x) => x != null).map(String);
      if (on) {
        for (const r of refs) if (!list.some((x) => entryCovers(x, r))) list.push(format(r));
      } else {
        removed = list.filter((x) => refs.some((r) => entryCovers(x, r)));
        list = list.filter((x) => !removed.includes(x));
      }
      if (list.length) fm[key] = list; else delete fm[key];
    });
    const names = refs.map(format).join(", ");
    new Notice(on ? `Passage Index: ignoring ${names} in this note.`
      : `Passage Index: no longer ignoring ${names}` + (removed.some((x) => !refs.some((r) => format(r) === x)) ? ` (removed ${removed.join(", ")})` : "") + ".");
  }

  // ---- Dimmed passages (pi-dim-passages, see dim.js) ---------------------------------------
  dimmedPassages(file) {
    const v = this.app.metadataCache.getFileCache(file)?.frontmatter?.[PDIM_KEY];
    return dimList(v).flatMap((x) => this.reader.parse(x));
  }
  // Dim (on) or undim (off) passages in `file`'s pane. Undimming removes any entry covering them.
  async setPassageDim(file, refs, on) {
    const entryCovers = (x, r) => this.reader.parse(String(x)).some((i) => covers(i, r));
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      let list = dimList(fm[PDIM_KEY]);
      if (on) {
        for (const r of refs) if (!list.some((x) => entryCovers(x, r))) list.push(format(r));
      } else list = list.filter((x) => !refs.some((r) => entryCovers(x, r)));
      if (list.length) fm[PDIM_KEY] = list;
      else delete fm[PDIM_KEY];
    });
    window.setTimeout(() => this.refreshViews(), 300);
  }

  // ---- Dimmed results (see dim.js) --------------------------------------------------------
  // The note's pi-dim entries that point at an existing note: { path, ref (null = every passage) }.
  dimEntries(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const out = [];
    for (const raw of dimList(fm?.[DIM_KEY])) {
      const e = parseDimEntry(raw);
      const dest = e && this.app.metadataCache.getFirstLinkpathDest(e.link, file.path);
      if (!dest) continue;
      out.push({ path: dest.path, ref: e.label ? this.reader.parse(e.label)[0] || null : null });
    }
    return out;
  }

  // "here": dimmed under this passage (or every passage) in the note being read; "muted": the
  // note has pi-mute; null: not dimmed.
  dimReason(dims, path, ref) {
    if (this.isMuted(path)) return "muted";
    return dims.some((d) => d.path === path && (!d.ref || format(d.ref) === format(ref))) ? "here" : null;
  }

  // The notes `file` links to, for the "linked" tag: Obsidian's resolved links, less links that
  // appear only in pi-dim (dimming a note isn't linking to it). Memoised per metadata cache entry.
  linkedPaths(file) {
    const resolved = this.app.metadataCache.resolvedLinks[file.path] || {};
    const cache = this.app.metadataCache.getFileCache(file);
    const fmLinks = cache?.frontmatterLinks || [];
    if (!fmLinks.some((l) => l.key === DIM_KEY || l.key.startsWith(DIM_KEY + "."))) return new Set(Object.keys(resolved));
    if (this.linkedMemo?.cache === cache) return this.linkedMemo.set;
    const set = new Set();
    const add = (l) => { const f = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(l.link), file.path); if (f) set.add(f.path); };
    for (const l of [...(cache.links || []), ...(cache.embeds || [])]) add(l);
    for (const l of fmLinks) if (!(l.key === DIM_KEY || l.key.startsWith(DIM_KEY + "."))) add(l);
    this.linkedMemo = { cache, set };
    return set;
  }

  isMuted(path) {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile && isMuteOn(this.app.metadataCache.getFileCache(f)?.frontmatter?.[MUTE_KEY]);
  }

  // Dim (on) or undim (off) the note at targetPath under `ref` in `file`'s pane. Undimming also
  // removes an entry without a passage (which dims it under every passage).
  async setDim(file, targetPath, ref, on) {
    const target = this.app.vault.getAbstractFileByPath(targetPath);
    if (!(target instanceof TFile)) return;
    const label = format(ref);
    const matches = (raw, anyPassage) => {
      const e = parseDimEntry(raw);
      if (!e || this.app.metadataCache.getFirstLinkpathDest(e.link, file.path)?.path !== targetPath) return false;
      if (!e.label) return anyPassage;
      const r = this.reader.parse(e.label)[0];
      return !!r && format(r) === label;
    };
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      let list = dimList(fm[DIM_KEY]);
      if (on) {
        if (!list.some((x) => matches(x, true))) list.push(dimEntry(this.app.metadataCache.fileToLinktext(target, file.path, true), label));
      } else list = list.filter((x) => !matches(x, true));
      if (list.length) fm[DIM_KEY] = list; else delete fm[DIM_KEY];
    });
    window.setTimeout(() => this.refreshViews(), 300);
  }

  // Mute (on) or unmute (off) a note: pi-mute in its own properties dims it in every pane.
  async setMuted(targetPath, on) {
    const target = this.app.vault.getAbstractFileByPath(targetPath);
    if (!(target instanceof TFile)) return;
    await this.app.fileManager.processFrontMatter(target, (fm) => { if (on) fm[MUTE_KEY] = true; else delete fm[MUTE_KEY]; });
    new Notice(on ? `Passage Index: ${target.basename} is muted (dimmed in every pane).` : `Passage Index: ${target.basename} is no longer muted.`);
    window.setTimeout(() => this.refreshViews(), 300);
  }

  // Build the whole index. A note that can't be read (error, or no answer within 5 s)
  // is skipped and reported, instead of stopping the build. Starting a new build
  // cancels any build still running.
  async buildIndex() {
    const gen = (this.buildGen = (this.buildGen || 0) + 1);
    this.ready = false;
    const index = new PassageIndex(this.reader, this.settings);
    this.index = index;
    const files = this.app.vault.getMarkdownFiles();
    this.progress = { done: 0, total: files.length };
    this.skipped = [];
    this.refreshViews();
    const t0 = Date.now();
    const timeout = (ms) => new Promise((_, rej) => window.setTimeout(() => rej(new Error("timed out")), ms));
    try {
      for (let i = 0; i < files.length; i++) {
        if (gen !== this.buildGen) return; // superseded by a newer build
        try {
          await Promise.race([this.indexFile(files[i]), timeout(5000)]);
        } catch (e) {
          this.skipped.push(files[i].path);
          console.warn(`Passage Index: skipped ${files[i].path}:`, e);
        }
        this.progress.done = i + 1;
        if (i % 100 === 99) { await new Promise((r) => window.setTimeout(r, 0)); this.refreshViews(); }
      }
    } finally {
      if (gen === this.buildGen) {
        this.ready = true;
        const s = index.stats();
        this.lastBuild = `${s.notes} notes, ${s.refs} references, ${Date.now() - t0} ms` +
          (this.skipped.length ? `, ${this.skipped.length} skipped (see console)` : "");
        this.refreshViews();
      }
    }
  }

  // Re-index a changed file after a short pause, so typing doesn't re-scan on every key.
  queue(file) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    if (this.isExcluded(file.path) && !this.index.files.has(file.path)) return; // e.g. a wizard Bible being written
    window.clearTimeout(this.pending.get(file.path));
    this.pending.set(file.path, window.setTimeout(async () => {
      this.pending.delete(file.path);
      try { await this.indexFile(file); } catch (e) { console.warn(`Passage Index: couldn't re-index ${file.path}:`, e); }
      this.refreshViews();
    }, 1500));
  }

  // The verse star in a main-area tab (reused if one is open). focus null: just open it.
  // Open connections from the command: centred on the current note's main passage (a Bible
  // verse or verses), with the verse shown before kept in the tab's history (its Back arrow).
  // A note without one opens the tab as it was.
  async openStarHere() {
    const f = this.app.workspace.getActiveFile();
    const m = (f && this.index.files.get(f.path)?.main || []).find((r) => r.book <= 66 && r.v1 != null);
    if (!m) return this.openStar(null);
    const old = this.app.workspace.getLeavesOfType(STAR_VIEW)[0]?.view?.st;
    const history = old?.focus ? [...(old.history || []), old.focus] : [];
    const focus = { book: m.book, bookName: m.bookName, c1: m.c1, v1: m.v1, c2: m.c2, v2: m.v2 };
    const same = old?.focus && ["book", "c1", "v1", "c2", "v2"].every((k) => old.focus[k] === focus[k]);
    return this.openStar(focus, same ? old.history || [] : history);
  }

  async openStar(focus, history = []) {
    const ws = this.app.workspace;
    const leaf = ws.getLeavesOfType(STAR_VIEW)[0] || ws.getLeaf("tab");
    const state = focus ? { focus, history: [...history] } : {};
    await leaf.setViewState({ type: STAR_VIEW, active: true, state });
    ws.revealLeaf(leaf);
  }

  refreshViews() {
    // A pane in a hidden tab may still be a deferred placeholder without render();
    // it renders itself when shown (onOpen). Never let a refresh stop an index build.
    for (const leaf of [...this.app.workspace.getLeavesOfType(VIEW_TYPE), ...this.app.workspace.getLeavesOfType(STAR_VIEW)]) {
      try { if (typeof leaf.view?.render === "function") leaf.view.render(); }
      catch (e) { console.warn("Passage Index: couldn't refresh pane:", e); }
    }
    for (const m of this.mapBlocks || []) {
      try { m.render(); } catch (e) { console.warn("Passage Index: couldn't refresh map:", e); }
    }
  }

  async activateView() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  // Open a result in a new tab and jump to the line, without covering the note being read.
  // Then highlight the reference for a few seconds.
  async openResult(path, line, col, refText, where = "tab") {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    const leaf = where === "split" ? this.app.workspace.getLeaf("split", "vertical") : this.app.workspace.getLeaf("tab");
    await leaf.openFile(file, line >= 0 ? { eState: { line } } : {});
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.showRef(leaf.view, line, col, refText);
  }

  // ---- Back / Forward ------------------------------------------------------------------
  // Obsidian's own Back works inside one tab; notes opened from the pane go to new tabs, so the
  // pane keeps its own list of the notes you've been in, across tabs. In memory only.
  // this.history = { list: [path…], at }
  historyAdd(file) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const h = (this.history ||= { list: [], at: -1 });
    if (this.historyMoving) { this.historyMoving = false; return; }
    if (h.list[h.at] === file.path) return;
    h.list = h.list.slice(0, h.at + 1);
    h.list.push(file.path);
    if (h.list.length > 100) h.list.shift();
    h.at = h.list.length - 1;
  }

  // The note `step` places back (-1) or forward (1), skipping notes that no longer exist.
  historyTarget(step) {
    const h = this.history;
    if (!h) return null;
    for (let i = h.at + step; i >= 0 && i < h.list.length; i += step) {
      const f = this.app.vault.getAbstractFileByPath(h.list[i]);
      if (f instanceof TFile) return { i, file: f };
    }
    return null;
  }

  // Go there: its tab comes to the front if it's still open, otherwise it opens in a new tab.
  async historyGo(step) {
    const t = this.historyTarget(step);
    if (!t) return;
    this.history.at = t.i;
    this.historyMoving = true;
    const leaf = this.leafFor(t.file);
    if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
    else {
      const nl = this.app.workspace.getLeaf("tab");
      await nl.openFile(t.file);
      this.app.workspace.setActiveLeaf(nl, { focus: true });
    }
    // If nothing fired file-open (the same note), don't swallow the next real one.
    window.setTimeout(() => { this.historyMoving = false; }, 300);
    this.refreshViews();
  }

  // "Start a note" on a passage with no note of its own: asks for a name and folder, then
  // makes a plain note whose body starts with a link to the note you came from (no
  // properties, no template: add your own). The new note opens.
  startNote(ref, fromFile) {
    new StartNoteModal(this.app, this, ref, fromFile).open();
  }

  // A suggested folder for a new note on `ref`: where notes about the same book already are
  // (the folder used most), else the last folder used, else Obsidian's new-note location.
  noteFolderFor(ref, fromFile) {
    const count = new Map();
    for (const e of this.index.files.values()) {
      if (!e.main.some((m) => m.book === ref.book)) continue;
      const dir = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
      count.set(dir, (count.get(dir) || 0) + 1);
    }
    const best = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best) return best[0];
    if (this.lastNoteFolder != null) return this.lastNoteFolder;
    const parent = this.app.fileManager.getNewFileParent(fromFile?.path || "").path;
    return parent === "/" ? "" : parent;
  }

  async createStartedNote(path, body) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) await this.app.vault.createFolder(dir);
    const file = await this.app.vault.create(path, body);
    this.lastNoteFolder = dir;
    await this.openResult(file.path, -1);
    // Cursor at the end, under the link, ready for a template or writing.
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file === file && view.editor) {
      const last = view.editor.lastLine();
      view.editor.setCursor({ line: last, ch: view.editor.getLine(last).length });
    }
    return file;
  }

  // ---- Rabbit trails ---------------------------------------------------------------------
  // A passage to come back to, saved as one line in one note (setting `rabbitTrails`):
  //   - Daniel 7:13 — why John joins it to Zech 12:10 (from [[Revelation 1v7-8]], 2026-11-14)
  // Plain text, so PI reads it like any note: the pane shows the line again in notes that touch
  // Daniel 7:13 (and in the note it was saved from). Delete the line when you're done with it.

  rabbitPath() {
    const p = normalizePath((this.settings.rabbitTrails || "").trim() || DEFAULTS.rabbitTrails);
    return /\.md$/i.test(p) ? p : `${p}.md`;
  }

  // A new rabbit-trails note from settings: read it (even in an excluded folder), and re-check
  // the old one (dropped from the index if it's in an excluded folder).
  async setRabbitPath(v) {
    const old = this.rabbitPath();
    this.settings.rabbitTrails = (v || "").trim() || DEFAULTS.rabbitTrails;
    await this.saveSettings();
    for (const p of new Set([old, this.rabbitPath()])) {
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile) await this.indexFile(f);
    }
    this.refreshViews();
  }

  saveRabbitTrail(ref, fromFile) {
    new RabbitTrailModal(this.app, this, ref, fromFile).open();
  }

  // ---- Add intertext… --------------------------------------------------------------------
  // A small window that writes one line into the note's Intertexts section, so nobody has to
  // learn the syntax. ref: the other passage to start with (optional).
  addIntertext(file, ref) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    new IntertextModal(this.app, this, file, ref).open();
  }

  async writeIntertext(file, line) {
    await this.app.vault.process(file, (t) => addIntertextLine(t, line, this.settings.intertextHeadings));
    // Open the pane's Intertexts section for this note, so the new line is seen.
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const st = leaf.view?.openState;
      if (st) st.set(file.path, { ...(st.get(file.path) || {}), __intertexts: true });
    }
    new Notice(`Intertext added to ${file.basename}`);
  }

  // Adds a line at the end of the rabbit-trails note (making the note, and its folder, if needed).
  async appendRabbitTrail(line) {
    const path = this.rabbitPath();
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) {
      await this.app.vault.process(f, (t) => `${t}${t && !t.endsWith("\n") ? "\n" : ""}${line}\n`);
    } else {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) await this.app.vault.createFolder(dir);
      await this.app.vault.create(path, `${line}\n`);
    }
    new Notice(`Saved to ${path.split("/").pop().replace(/\.md$/, "")}`);
  }

  // Deletes one saved rabbit-trail line (see removeLine). Always asks first, showing the line:
  // trails hold reminders the user wrote.
  removeRabbitTrail(item) {
    new RemoveRabbitTrailModal(this.app, this, item).open();
  }

  // Deletes one line (path, line number and trimmed text, as the index holds them). If the note
  // changed since, the line is found by its text; if it's gone, nothing is written. True if removed.
  async removeLine(item) {
    const f = this.app.vault.getAbstractFileByPath(item.path);
    if (!(f instanceof TFile)) return false;
    let done = false;
    await this.app.vault.process(f, (t) => {
      const lines = t.split("\n");
      const same = (i) => (lines[i] || "").trim().slice(0, 2000) === item.lineText;
      const i = same(item.line) ? item.line : lines.findIndex((_, j) => same(j));
      if (i < 0) return t;
      lines.splice(i, 1);
      done = true;
      return lines.join("\n");
    });
    return done;
  }

  // Remove an intertext (row: a line at row.path). Always asks first, showing the line; if the
  // link is also recorded at the other end, offers to remove it there too.
  removeIntertext(row) {
    new RemoveIntertextModal(this.app, this, row, this.index.partnerLines(row)).open();
  }

  // The saved lines to show in a note's pane: those whose passage it touches, and those saved
  // from it (their "from" link points to it).
  rabbitTrailsFor(file) {
    const path = this.rabbitPath();
    if (!file || file.path === path) return [];
    const fromLines = [...this.rabbitFrom().entries()].filter(([, f]) => f === file).map(([line]) => line);
    return this.index.parkedFor(file.path, path, fromLines);
  }

  // Where each saved line came from: line number → the note its last link points to. The
  // "(from [[Note]], date)" part ends the line, so a link written in the "why" (before it)
  // isn't taken for the source. Links come in note order, so a later one replaces an earlier.
  rabbitFrom() {
    const path = this.rabbitPath();
    const pf = this.app.vault.getAbstractFileByPath(path);
    const out = new Map();
    if (!(pf instanceof TFile)) return out;
    for (const l of this.app.metadataCache.getFileCache(pf)?.links || []) {
      const line = l.position.start.line;
      const f = this.app.metadataCache.getFirstLinkpathDest(l.link.split("#")[0], path);
      if (f) out.set(line, f);
    }
    return out;
  }

  // Scroll a note's view to a reference and highlight it for a few seconds.
  showRef(view, line, col, refText) {
    if (line < 0 || !(view instanceof MarkdownView)) return;
    if (view.getMode() === "preview") { view.setEphemeralState({ line }); return; }
    if (!view.editor) return;
    const editor = view.editor;
    if (line >= editor.lineCount()) return;

    // Find the reference on the line. The note may have been edited since indexing,
    // so look for the text near the remembered column, then anywhere on the line.
    const lineStr = editor.getLine(line);
    let ch = -1;
    if (refText) {
      ch = lineStr.slice(col).startsWith(refText) ? col : lineStr.indexOf(refText);
    }
    const from = { line, ch: ch >= 0 ? ch : 0 };
    const to = { line, ch: ch >= 0 ? ch + refText.length : lineStr.length };
    editor.setCursor(from);
    editor.scrollIntoView({ from, to }, true);

    const cm = editor.cm; // CodeMirror 6 view (source and live preview modes)
    if (!cm || view.getMode() !== "source") return;
    window.clearTimeout(this.flashTimer);
    cm.dispatch({ effects: flashEffect.of({ from: editor.posToOffset(from), to: editor.posToOffset(to) }) });
    this.flashTimer = window.setTimeout(() => {
      try { cm.dispatch({ effects: flashEffect.of(null) }); } catch { /* tab closed */ }
    }, (this.settings.flashSeconds || 3) * 1000);
  }

  // The pane's group header: show where the note being read cites this passage. Each
  // click on the same group moves on to the next place.
  showInNote(file, g) {
    const places = this.index.placesIn(file.path, g.ref);
    if (!places.length) { new Notice(`${g.label} isn't cited in the body of this note.`); return; }
    const key = file.path + "|" + g.key;
    this.cycle = this.cycle?.key === key ? { key, i: (this.cycle.i + 1) % places.length } : { key, i: 0 };
    const p = places[this.cycle.i];
    const leaf = this.leafFor(file);
    if (!leaf) return;
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.showRef(leaf.view, p.line, p.col, p.text);
    if (places.length > 1) new Notice(`${g.label}: ${this.cycle.i + 1} of ${places.length}`, 1500);
  }

  // The open tab showing this note: the most recent one if it is, otherwise any.
  leafFor(file) {
    const recent = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
    if (recent?.view instanceof MarkdownView && recent.view.file?.path === file.path) return recent;
    return this.app.workspace.getLeavesOfType("markdown").find((l) => l.view.file?.path === file.path) || null;
  }

  // Bible text for the verse pop-up. Each translation is one file, bibles/<id>.json, in the
  // plugin's own folder. That folder isn't part of the vault's file list, so the Vault API
  // can't see it; the adapter is the way to read and write there.
  bibleDir() { return normalizePath(`${this.manifest.dir}/bibles`); }
  biblePath(id) { return normalizePath(`${this.bibleDir()}/${id}.json`); }

  // Ids of the translations downloaded so far, in catalog order (custom ids last). Cached;
  // a download or delete clears the cache.
  async downloadedBibles() {
    if (!this.downloadedIds) {
      const adapter = this.app.vault.adapter;
      let ids = [];
      if (await adapter.exists(this.bibleDir())) {
        const { files } = await adapter.list(this.bibleDir());
        ids = files.map((f) => f.split("/").pop()).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
      }
      const order = (x) => { const i = TRANSLATIONS.findIndex((t) => t.id === x); return i < 0 ? 999 : i; };
      this.downloadedIds = ids.sort((a, b) => order(a) - order(b));
    }
    return [...this.downloadedIds];
  }

  // A translation, read on first use and kept (one at a time). Null if it isn't downloaded.
  loadBible(id = this.settings.bibleTranslation) {
    if (!VALID_ID.test(id || "")) return Promise.resolve(null);
    if (this.bibleCache?.id === id) return Promise.resolve(this.bibleCache.bible);
    if (this.bibleLoading?.id !== id) {
      const path = this.biblePath(id);
      const adapter = this.app.vault.adapter;
      const promise = (async () => {
        if (!(await adapter.exists(path))) return null;
        return JSON.parse(await adapter.read(path));
      })().catch((e) => { console.error(`Passage Index: couldn't read ${path}:`, e); return null; })
        .then((b) => {
          if (this.bibleLoading?.promise === promise) this.bibleLoading = null;
          if (b) this.bibleCache = { id, bible: b };
          return b;
        });
      this.bibleLoading = { id, promise };
    }
    return this.bibleLoading.promise;
  }

  // Section headings for grouping the pane, kept apart from the pop-up's Bible (which may be
  // another translation): only the headings and chapter lengths. undefined = not loaded yet;
  // null = not downloaded, or downloaded before 0.0.35 (no headings).
  sectionsCache(id) {
    return this.sectionData?.id === id ? this.sectionData.data : undefined;
  }
  async loadSections(id) {
    if (this.sectionData?.id === id) return this.sectionData.data;
    if (this.sectionLoading?.id === id) return this.sectionLoading.promise;
    const promise = (async () => {
      let data = null;
      try {
        const path = this.biblePath(id);
        // The pop-up's translation is read once and kept (loadBible): take the headings from
        // it rather than read and parse the same file again (bug 10).
        const b = id === this.settings.bibleTranslation ? await this.loadBible(id)
          : VALID_ID.test(id || "") && await this.app.vault.adapter.exists(path)
            ? JSON.parse(await this.app.vault.adapter.read(path)) : null;
        if (b) {
          if (b.sections && Object.keys(b.sections).length) {
            const books = {};
            for (const [k, chs] of Object.entries(b.books || {})) books[k] = chs.map((c) => ({ length: c.length }));
            data = { sections: b.sections, books };
          }
        }
      } catch (e) { console.error(`Passage Index: couldn't read section headings from ${id}:`, e); }
      this.sectionData = { id, data };
      this.sectionLoading = null;
      return data;
    })();
    this.sectionLoading = { id, promise };
    return promise;
  }

  // Download a translation from the Free Use Bible API (bible.helloao.org), trim it, and
  // store it. The only time Passage Index goes online, and only when asked. True if it worked.
  async downloadBible(id) {
    if (!VALID_ID.test(id || "")) { new Notice(`Passage Index: "${id}" isn't a valid translation id.`); return false; }
    this.downloading = this.downloading || new Set();
    if (this.downloading.has(id)) return false;
    this.downloading.add(id);
    const info = translationInfo(id);
    const notice = new Notice(`Passage Index: downloading the ${info.short}…`, 0);
    try {
      const res = await requestUrl({ url: downloadUrl(id) });
      notice.setMessage(`Passage Index: preparing the ${info.short}…`);
      const size = await this.storeBible(id, res.json, info.short);
      notice.setMessage(`Passage Index: the ${info.short} is ready (${(size / 1e6).toFixed(1)} MB).`);
      window.setTimeout(() => notice.hide(), 4000);
      return true;
    } catch (e) {
      console.error(`Passage Index: couldn't download ${id}:`, e);
      const why = e?.status === 404 ? "No translation has that id." : e?.status ? `The server answered ${e.status}.` : "Check your internet connection.";
      notice.setMessage(`Passage Index: couldn't download the ${info.short}. ${why}`);
      window.setTimeout(() => notice.hide(), 8000);
      return false;
    } finally {
      this.downloading.delete(id);
    }
  }

  // Trim a complete.json from the API and save it as the hidden copy (bibles/<id>.json) that
  // the pop-up, the pane's passage text and sections read. Used by downloadBible and by the
  // Bible wizard, which already has the download in hand. Returns the size written; throws.
  async storeBible(id, complete, short) {
    if (!VALID_ID.test(id || "")) throw new Error(`"${id}" isn't a valid translation id.`);
    const bible = trimBible(complete, short);
    if (!Object.keys(bible.books).length) throw new Error("the download has no books");
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.bibleDir()))) await adapter.mkdir(this.bibleDir());
    const json = JSON.stringify(bible);
    await adapter.write(this.biblePath(id), json);
    (this.bookLists ||= new Map()).set(id, Object.keys(bible.books));
    this.downloadedIds = null;
    if (this.bibleCache?.id === id) this.bibleCache = null;
    if (this.sectionData?.id === id) { this.sectionData = null; this.refreshViews(); }
    return json.length;
  }

  // The book codes in a downloaded translation. Kept in memory; a copy downloaded in an earlier
  // session is read once to find out (only when the pop-up needs it). [] if not downloaded.
  async bookList(id) {
    this.bookLists ||= new Map();
    if (!this.bookLists.has(id)) {
      const bible = this.bibleCache?.id === id ? this.bibleCache.bible : await (async () => {
        const path = this.biblePath(id);
        if (!(await this.app.vault.adapter.exists(path))) return null;
        return JSON.parse(await this.app.vault.adapter.read(path));
      })().catch(() => null);
      this.bookLists.set(id, bible ? Object.keys(bible.books || {}) : []);
    }
    return this.bookLists.get(id);
  }

  // Downloaded translations (other than `except`) that have this book, in catalog order.
  async translationsWith(code, except) {
    const out = [];
    for (const id of await this.downloadedBibles()) {
      if (id !== except && hasBook(await this.bookList(id), code)) out.push(id);
    }
    return out;
  }

  async deleteBible(id) {
    if (!VALID_ID.test(id || "")) return;
    const path = this.biblePath(id);
    if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.remove(path);
    this.bookLists?.delete(id);
    this.downloadedIds = null;
    if (this.bibleCache?.id === id) this.bibleCache = null;
    if (this.sectionData?.id === id) { this.sectionData = null; this.refreshViews(); }
  }

  // --- Bible wizard: a whole translation written into the vault as notes (optional) ---

  // The raw translation from the API (the wizard needs the headings and footnotes that the
  // pop-up's trimmed copy drops). Throws with a readable message.
  async fetchComplete(id) {
    if (!VALID_ID.test(id || "")) throw new Error(`"${id}" isn't a valid translation id.`);
    try {
      return (await requestUrl({ url: downloadUrl(id) })).json;
    } catch (e) {
      throw new Error(e?.status === 404 ? "No translation has that id." : e?.status ? `The server answered ${e.status}.` : "Couldn't connect. Check your internet connection.");
    }
  }

  // Planned notes whose names are already used elsewhere in the vault ("Revelation", "Daniel 7"),
  // which would make links like [[Revelation]] ambiguous.
  nameConflicts(plan) {
    const names = new Set(plan.files.map((f) => f.path.split("/").pop().replace(/\.md$/, "").toLowerCase()));
    return this.app.vault.getMarkdownFiles()
      .filter((f) => !f.path.startsWith(plan.base + "/") && names.has(f.basename.toLowerCase()))
      .map((f) => f.path);
  }

  // What's already in a plan's folder when it isn't a Bible the wizard made there: the notes
  // writeBible would replace, and the other files (Remove would trash them with the folder).
  // Null when the folder is new or is already that wizard Bible (regenerating).
  folderClash(plan) {
    if ((this.settings.bibles || []).some((b) => b.base === plan.base)) return null;
    const folder = this.app.vault.getAbstractFileByPath(normalizePath(plan.base));
    if (!(folder instanceof TFolder)) return null;
    const planned = new Set(plan.files.map((f) => normalizePath(f.path)));
    const replaced = [], others = [];
    const walk = (dir) => {
      for (const c of dir.children) {
        if (c instanceof TFolder) walk(c);
        else (planned.has(c.path) ? replaced : others).push(c.path);
      }
    };
    walk(folder);
    return replaced.length || others.length ? { replaced, others } : null;
  }

  // Write a plan's notes. Existing notes at the same paths are replaced (regenerate). The
  // translation's folder is added to the excluded folders first, so the index skips it.
  // onProgress(done, total); stops early if shouldStop() returns true. Returns notes written.
  async writeBible(plan, entry, onProgress, shouldStop) {
    const s = this.settings;
    // Passage Index's own list, even when Obsidian's Excluded files already has the folder:
    // turning off "Keep Bibles out of search" takes it out of Obsidian's list.
    if (!this.ownExcludedBy(plan.base + "/x.md")) { s.excludedFolders.push(plan.base); await this.saveSettings(); }
    const vault = this.app.vault;
    for (const dir of plan.folders) {
      const p = normalizePath(dir);
      if (!vault.getAbstractFileByPath(p)) await vault.createFolder(p);
    }
    let done = 0;
    for (const f of plan.files) {
      if (shouldStop?.()) break;
      const p = normalizePath(f.path);
      const existing = vault.getAbstractFileByPath(p);
      if (existing instanceof TFile) await vault.process(existing, () => f.content);
      else await vault.create(p, f.content);
      done++;
      if (done % 25 === 0) { onProgress?.(done, plan.files.length); await new Promise((r) => window.setTimeout(r, 0)); }
    }
    onProgress?.(done, plan.files.length);
    s.bibles = (s.bibles || []).filter((b) => b.base !== entry.base).concat(done ? [entry] : []);
    await this.saveSettings();
    await this.syncSearchExclusions();
    return done;
  }

  // Remove a wizard Bible: its folder goes to the trash (Obsidian's trash setting decides where).
  async removeBible(entry) {
    const folder = this.app.vault.getAbstractFileByPath(normalizePath(entry.base));
    if (folder instanceof TFolder) {
      if (this.app.fileManager.trashFile) await this.app.fileManager.trashFile(folder);
      else await this.app.vault.trash(folder, true);
    }
    this.settings.bibles = (this.settings.bibles || []).filter((b) => b.base !== entry.base);
    this.settings.excludedFolders = this.settings.excludedFolders.filter((f) => f !== entry.base);
    await this.saveSettings();
    await this.syncSearchExclusions();
  }

  // Regenerate a wizard Bible with the options it was made with (downloads it again).
  async regenerateBible(entry) {
    const notice = new Notice(`Passage Index: downloading the ${entry.short}…`, 0);
    try {
      const complete = await this.fetchComplete(entry.id);
      const plan = planBible(complete, entry.options, entry.short, entry.name);
      const n = await this.writeBible(plan, { ...entry, chapters: plan.chapters, created: localDate() },
        (d, t) => notice.setMessage(`Passage Index: writing the ${entry.short}… ${d} of ${t}`));
      // The same download refreshes the hidden copy for the verse pop-up.
      const copied = await this.storeBible(entry.id, complete, entry.short).then(() => true, (e) => { console.error("Passage Index: couldn't save the pop-up copy:", e); return false; });
      notice.setMessage(`Passage Index: the ${entry.short} was regenerated (${n} notes)${copied ? " and is ready for the verse pop-up" : ""}.`);
    } catch (e) {
      console.error("Passage Index: regenerate failed:", e);
      notice.setMessage(`Passage Index: couldn't regenerate the ${entry.short}. ${e.message || ""}`);
    }
    window.setTimeout(() => notice.hide(), 6000);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // Keep Obsidian's "Excluded files" in step with the wizard Bibles: add their folders when the
  // setting is on, take out only the entries PI added when it's off or a Bible is removed.
  // Entries the user added themselves are never touched.
  async syncSearchExclusions() {
    const vault = this.app.vault;
    if (typeof vault.getConfig !== "function" || typeof vault.setConfig !== "function") return;
    const s = this.settings;
    const want = s.hideBiblesFromSearch ? (s.bibles || []).map((b) => b.base.replace(/\/$/, "") + "/") : [];
    const mine = s.searchHidden || [];
    const current = Array.isArray(vault.getConfig("userIgnoreFilters")) ? vault.getConfig("userIgnoreFilters") : [];
    const next = current.filter((f) => !mine.includes(f) || want.includes(f));
    const added = [];
    for (const f of want) if (!next.includes(f)) { next.push(f); added.push(f); }
    // Remember ours: ones we just added, plus ones we added earlier and still want.
    s.searchHidden = want.filter((f) => added.includes(f) || mine.includes(f));
    if (next.length !== current.length || next.some((f, i) => f !== current[i])) vault.setConfig("userIgnoreFilters", next);
    await this.saveSettings();
  }
}

// ---- Coverage map ---------------------------------------------------------------------
// Drawn by the pane's Map tab and by `pi-map` code blocks. Two levels: a book's chapters,
// then one chapter's verses. Shade = mentions (0 / 1 / 2–3 / 4+); a dot = some note's main
// passage; an outline = the note being read. Click a verse for the notes that cite it.
const MAP_ABBR = ["Gen", "Exod", "Lev", "Num", "Deut", "Josh", "Judg", "Ruth", "1 Sam", "2 Sam", "1 Kgs", "2 Kgs",
  "1 Chr", "2 Chr", "Ezra", "Neh", "Esth", "Job", "Ps", "Prov", "Eccl", "Song", "Isa", "Jer", "Lam", "Ezek", "Dan",
  "Hos", "Joel", "Amos", "Obad", "Jonah", "Mic", "Nah", "Hab", "Zeph", "Hag", "Zech", "Mal",
  "Matt", "Mark", "Luke", "John", "Acts", "Rom", "1 Cor", "2 Cor", "Gal", "Eph", "Phil", "Col", "1 Thess", "2 Thess",
  "1 Tim", "2 Tim", "Titus", "Phlm", "Heb", "Jas", "1 Pet", "2 Pet", "1 John", "2 John", "3 John", "Jude", "Rev"];
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Mentions per book (for shading the book picker), one pass over the index.
function bookTotals(index, skip = null) {
  const t = new Map();
  for (const e of index.files.values()) if (e.path !== skip) for (const r of e.refs) t.set(r.book, (t.get(r.book) || 0) + 1);
  return t;
}

// state: { book, chapter, verse, picking } (changed in place). opts:
//   file: the note being read (outlined), or null
//   rerender(): redraw after a state change
//   hoverParent: a Component for Obsidian's page preview
//   wireVerse(el, g): Ctrl + hover pop-up (the pane only)
function drawMap(el, plugin, state, opts) {
  const index = plugin.index;
  const wrap = el.createDiv({ cls: "pi-map" });
  const nav = wrap.createDiv({ cls: "pi-map-nav" });
  const name = BOOK_NAME[state.book] || "";

  if (state.chapter) {
    const back = nav.createDiv({ cls: "pi-map-back clickable-icon", attr: { "aria-label": `Back to ${name}` } });
    setIcon(back, "arrow-left");
    back.addEventListener("click", () => { state.chapter = null; state.verse = null; opts.rerender(); });
  }
  const pick = nav.createDiv({ cls: "pi-map-book" + (state.picking ? " is-open" : ""), text: state.chapter ? `${name} ${state.chapter}` : name });
  setIcon(pick.createSpan({ cls: "pi-map-caret" }), state.picking ? "chevron-up" : "chevron-down");
  pick.setAttr("aria-label", "Choose a book");
  pick.addEventListener("click", () => { state.picking = !state.picking; opts.rerender(); });
  // Back to where this map started (the note's book, or the block's book/chapter).
  const home = opts.home;
  if (home && (state.book !== home.book || state.chapter !== home.chapter || state.verse || state.picking)) {
    const h = nav.createDiv({ cls: "pi-map-home clickable-icon", attr: { "aria-label": opts.file && !opts.block ? "Back to this note" : "Back to the start" } });
    setIcon(h, "locate");
    h.addEventListener("click", () => { Object.assign(state, home, { verse: null, picking: false }); opts.rerender(); });
  }

  if (state.picking) {
    const totals = bookTotals(index, plugin.rabbitPath());
    for (const [label, from, to] of [["Old Testament", 1, 39], ["New Testament", 40, 66]]) {
      wrap.createDiv({ cls: "pi-map-label", text: label });
      const grid = wrap.createDiv({ cls: "pi-map-books" });
      for (let b = from; b <= to; b++) {
        const n = totals.get(b) || 0;
        const cell = grid.createDiv({ cls: `pi-map-bk pi-lv${level(Math.ceil(n / 4))}` + (b === state.book ? " is-current" : ""),
          text: MAP_ABBR[b - 1], attr: { "aria-label": `${BOOK_NAME[b]}: ${plural(n, "mention")}` } });
        cell.addEventListener("click", () => { Object.assign(state, { book: b, chapter: null, verse: null, picking: false }); opts.rerender(); });
      }
    }
    return;
  }

  // The rabbit-trails note is left out: a passage saved for later isn't studied yet.
  const cov = coverage(index, state.book, { broadChapters: plugin.settings.broadChapters || 2, skip: plugin.rabbitPath() });
  if (!cov) { wrap.createDiv({ cls: "pi-empty", text: `No map for ${name || "this book"} (Bible books only).` }); return; }
  const mine = opts.file ? marks(index.files.get(opts.file.path)?.main || [], state.book) : { chapters: new Set(), verses: new Set() };
  const bookName = BOOK_NAME[state.book];

  if (!state.chapter) {
    const covered = cov.chapters.filter((c) => c.mentions).length;
    wrap.createDiv({ cls: "pi-map-sum", text: `${covered} of ${plural(cov.chapters.length, "chapter")} mentioned` });
    const grid = wrap.createDiv({ cls: "pi-map-grid" });
    for (const ch of cov.chapters) {
      const vs = ch.verse.filter((v) => v.mentions).length;
      const cell = grid.createDiv({ cls: `pi-map-sq pi-lv${level(ch.mentions)}` + (mine.chapters.has(ch.c) ? " is-mine" : ""),
        text: String(ch.c),
        attr: { "aria-label": `${bookName} ${ch.c}: ${plural(ch.mentions, "mention")} in ${plural(ch.notes.size, "note")}; ${vs} of ${ch.verses} verses` } });
      if (ch.isMain) cell.createSpan({ cls: "pi-map-dot" });
      cell.addEventListener("click", () => { state.chapter = ch.c; state.verse = null; opts.rerender(); });
      opts.wireVerse?.(cell, { label: `${bookName} ${ch.c}`, ref: { book: state.book, bookName, c1: ch.c, v1: null, c2: ch.c, v2: null } });
    }
    legend(wrap);
    return;
  }

  const ch = cov.chapters[state.chapter - 1];
  if (!ch) { state.chapter = null; opts.rerender(); return; }
  const covered = ch.verse.filter((v) => v.mentions).length;
  wrap.createDiv({ cls: "pi-map-sum", text: `${covered} of ${plural(ch.verses, "verse")} mentioned` +
    (ch.chapterMentions ? ` · ${plural(ch.chapterMentions, "whole-chapter mention")}` : "") });
  const grid = wrap.createDiv({ cls: "pi-map-grid" });
  for (const v of ch.verse) {
    const cell = grid.createDiv({ cls: `pi-map-sq pi-lv${level(v.mentions)}` + (mine.verses.has(`${ch.c}:${v.v}`) ? " is-mine" : "") +
      (state.verse === v.v ? " is-selected" : ""), text: String(v.v),
      attr: { "aria-label": `${bookName} ${ch.c}:${v.v}: ${plural(v.mentions, "mention")} in ${plural(v.notes.size, "note")}` } });
    if (v.isMain) cell.createSpan({ cls: "pi-map-dot" });
    cell.addEventListener("click", () => { state.verse = state.verse === v.v ? null : v.v; opts.rerender(); });
    opts.wireVerse?.(cell, { label: `${bookName} ${ch.c}:${v.v}`, ref: { book: state.book, bookName, c1: ch.c, v1: v.v, c2: ch.c, v2: v.v } });
  }
  legend(wrap);

  // The notes: for the selected verse, or the whole-chapter mentions when none is selected.
  const v = state.verse ? ch.verse[state.verse - 1] : null;
  const notes = v ? v.notes : ch.chapterNotes;
  if (!v && !notes.size) wrap.createDiv({ cls: "pi-none", text: "Click a verse to list its notes." });
  else {
    wrap.createDiv({ cls: "pi-map-label", text: v ? `${bookName} ${ch.c}:${v.v} — ${plural(notes.size, "note")}` : `Whole-chapter mentions — ${plural(notes.size, "note")}` });
    const list = wrap.createDiv({ cls: "pi-list" });
    const sorted = [...notes.values()].sort((a, b) => (b.count - a.count) || a.path.localeCompare(b.path));
    if (!sorted.length) list.createDiv({ cls: "pi-none", text: "No notes." });
    for (const n of sorted) mapNoteItem(list, plugin, opts, n, n.count > 1 ? `×${n.count}` : null);
  }
  if (v) drawMapStar(wrap, plugin, state, opts, { book: state.book, bookName, c1: ch.c, v1: v.v, c2: ch.c, v2: v.v });
  // A picked verse gets the star; the chapter chips show for the whole chapter only.
  else drawAlsoCited(wrap, plugin, state, opts, { book: state.book, c: ch.c, v: null });
}

// ---- Verse star (0.4.0) ------------------------------------------------------------------
// The picked verse in the centre; around it, the verses the notes on it also cite, in Bible
// order (Old Testament down the left, New Testament down the right). Line thickness = notes
// sharing the link. Click a line for the notes behind it; click a dot to make it the centre
// (Back returns). Links shared by 2+ notes, or all of them (switch, or when fewer than
// STAR_MIN reach 2+). Drawn in the Map under the verse grid, and larger in its own tab
// (StarView). st = { focus, history, sel, all }.
const STAR_MIN = 3;
const STAR_VIEW = "passage-index-star";
const shortRef = (r) => format({ ...r, bookName: mapAbbr(r.book) });
const refKey = (r) => `${r.book}:${r.c1}:${r.v1}:${r.c2}:${r.v2}`;

// The Map's star: picking a verse in the grid starts a new one; recentring moves the grid to
// the new centre (state.star.base remembers which verse the star belongs to).
function drawMapStar(wrap, plugin, state, opts, picked) {
  if (state.star?.base !== refKey(picked)) state.star = { base: refKey(picked), focus: picked, history: [], sel: null, all: false };
  const st = state.star;
  drawVerseStar(wrap, plugin, st, { ...opts,
    onRecentre: (ref) => {
      Object.assign(state, { book: ref.book, chapter: ref.c1, verse: ref.v1 });
      st.base = refKey({ book: ref.book, c1: ref.c1, v1: ref.v1, c2: ref.c1, v2: ref.v1 });
    },
    openLarger: () => plugin.openStar(st.focus, st.history),
  });
}

// opts: rerender(), onRecentre(ref), openLarger(), big (the tab), wireVerse, hoverParent, file.
function drawVerseStar(wrap, plugin, st, opts) {
  const focus = st.focus;
  const t = plugin.settings;
  const s = verseStar(plugin.index, focus, { broadChapters: t.broadChapters || 2, skip: plugin.rabbitPath(),
    isHub: (p) => plugin.isHub(p), isTopic: (p) => plugin.isTopic(p),
    hubKey: `${plugin.hubKey()}|${t.topicProperty}=${(t.topicValues || []).join(",")}|${(t.topicFolders || []).join(",")}` });
  const name = opts.big ? format : shortRef;
  const here = name(focus);
  const recentre = (ref) => {
    st.focus = ref; st.sel = null; st.all = false;
    opts.onRecentre?.(ref);
    opts.rerender();
  };
  const go = (ref) => { st.history.push(focus); recentre(ref); };

  const head = wrap.createDiv({ cls: "pi-map-label pi-also-head pi-star-head" });
  if (st.history.length) {
    const back = head.createSpan({ cls: "pi-star-back clickable-icon", attr: { "aria-label": `Back to ${name(st.history[st.history.length - 1])}` } });
    setIcon(back, "arrow-left");
    back.addEventListener("click", () => recentre(st.history.pop()));
  }
  head.createSpan({ cls: "pi-star-title", text: `Connections: ${here}` });
  if (opts.openLarger) {
    const big = head.createSpan({ cls: "pi-star-larger clickable-icon", attr: { "aria-label": "Open larger in a tab" } });
    setIcon(big, "maximize-2");
    big.addEventListener("click", () => opts.openLarger());
  }

  const hubs = s.hubs ? ` · ${plural(s.hubs, "index note")} left out` : "";
  if (!s.notes) { wrap.createDiv({ cls: "pi-none", text: `No notes cite ${here} with a verse reference${hubs}.` }); return; }
  if (!s.dots.length) { wrap.createDiv({ cls: "pi-none", text: `The ${plural(s.notes, "note")} on ${here} cite no other verses${hubs}.` }); return; }

  const strong = s.dots.filter((d) => d.notes.length > 1);
  const fallback = strong.length < STAR_MIN && strong.length < s.dots.length;
  const showAll = st.all || fallback;
  const dots = showAll ? s.dots : strong;

  // Two lines: which notes the star is built from, then what the dots are (user, 2026-11-20:
  // "2+" read as if it were about the centre verse).
  wrap.createDiv({ cls: "pi-star-sum", text: `${plural(s.notes, "note")} on ${here}${hubs}` });
  const bar = wrap.createDiv({ cls: "pi-star-bar" });
  bar.createSpan({ cls: "pi-star-what", text: fallback
    ? (s.notes === 1
      ? `With one note, these are the ${plural(s.dots.length, "other passage")} it cites.`
      : strong.length
        ? `Only ${plural(strong.length, "passage")} cited by 2 or more of them, so all ${s.dots.length} they cite are shown.`
        : `No passage is cited by 2 or more of them, so all ${s.dots.length} they cite are shown.`)
    : st.all
      ? `All ${s.dots.length} passages they cite; thicker lines: cited by more of them.`
      : `${strong.length === 1 ? "1 passage" : `${strong.length} passages`} cited by 2 or more of them.` });
  if (!fallback && strong.length < s.dots.length) {
    const sw = bar.createSpan({ cls: "pi-also-chip pi-star-switch", text: st.all ? "Only 2 or more" : `Show all ${s.dots.length}` });
    sw.setAttr("aria-label", st.all ? "Show only the passages cited by 2 or more of these notes"
      : `Also show the ${plural(s.dots.length - strong.length, "passage")} cited by just one of these notes`);
    sw.addEventListener("click", () => { st.all = !st.all; opts.rerender(); });
  }

  // Set aside (per centre, saved in settings.starAside): a passage the user judges isn't a real
  // connection for this centre is faded, not removed. Right-click a dot or line, or use the
  // link under the diagram. The notes themselves don't change.
  const asideKey = refKey(focus);
  const asideRefs = () => plugin.settings.starAside?.[asideKey] || [];
  const vlo = (r) => r.c1 * 1000 + (r.v1 ?? 0), vhi = (r) => r.c2 * 1000 + (r.v2 ?? 999);
  const overlaps = (a, b) => a.book === b.book && vlo(a) <= vhi(b) && vlo(b) <= vhi(a);
  const isAside = (d) => asideRefs().some((r) => overlaps(r, d.ref));
  const setAside = async (d, on) => {
    const all = plugin.settings.starAside ||= {};
    const rest = asideRefs().filter((r) => !overlaps(r, d.ref));
    if (on) rest.push({ book: d.ref.book, c1: d.ref.c1, v1: d.ref.v1, c2: d.ref.c2, v2: d.ref.v2 });
    if (rest.length) all[asideKey] = rest;
    else delete all[asideKey];
    await plugin.saveSettings();
    opts.rerender();
  };
  const asideDots = s.dots.filter(isAside);
  if (asideDots.length) {
    const chip = bar.createSpan({ cls: "pi-also-chip pi-star-switch", text: `${asideDots.length} set aside · restore` });
    chip.setAttr("aria-label", `Set aside for ${here}: ${asideDots.map((d) => name(d.ref)).join(", ")}. Click to restore them all.`);
    chip.addEventListener("click", async () => {
      delete plugin.settings.starAside[asideKey];
      await plugin.saveSettings();
      opts.rerender();
    });
  }
  const aside = {
    has: isAside,
    menu: (evt, d) => {
      evt.preventDefault();
      const on = isAside(d);
      const menu = new Menu();
      menu.addItem((m) => m.setTitle(on ? `Restore ${name(d.ref)}` : `Set aside ${name(d.ref)} for ${here}`)
        .setIcon(on ? "undo-2" : "eye-off").onClick(() => setAside(d, !on)));
      menu.showAtMouseEvent(evt);
    },
  };

  drawStarSvg(wrap, opts, focus, dots, st, go, showAll, aside);

  const sel = st.sel && dots.find((d) => d.key === st.sel);
  if (!sel) { wrap.createDiv({ cls: "pi-none", text: "Click a line for the notes behind it, or a passage to put it in the centre." }); return; }
  const lab = wrap.createDiv({ cls: "pi-map-label pi-star-sel" });
  lab.createSpan({ text: `${here} and ${name(sel.ref)} — ${plural(sel.notes.length, "note")}` + (isAside(sel) ? " (set aside)" : "") });
  const acts = lab.createSpan({ cls: "pi-star-acts" });
  const ac = acts.createEl("a", { cls: "pi-star-go", text: isAside(sel) ? "Restore" : "Set aside", href: "#" });
  ac.setAttr("aria-label", isAside(sel) ? `Bring ${name(sel.ref)} back into the map for ${here}`
    : `Fade ${name(sel.ref)} on the map for ${here} only; your notes don't change`);
  ac.addEventListener("click", (evt) => { evt.preventDefault(); setAside(sel, !isAside(sel)); });
  if (sel.book <= 66) {
    const c = acts.createEl("a", { cls: "pi-star-go", text: "Centre here", href: "#" });
    c.addEventListener("click", (evt) => { evt.preventDefault(); go(sel.ref); });
  }
  const list = wrap.createDiv({ cls: "pi-list" });
  for (const n of sel.notes) mapNoteItem(list, plugin, opts, n, null, n.refs.join(", "));
}

// Plain SVG, no library. Dots sit on an ellipse, spaced evenly top to bottom on each side, so
// labels never overlap however many there are. The tab's star is wider, with full book names.
function drawStarSvg(wrap, opts, focus, dots, st, go, showAll, aside = null) {
  const big = !!opts.big;
  const W = big ? 820 : 340, cx = W / 2, a = big ? 220 : 64, row = big ? 22 : 17, pad = big ? 24 : 16;
  const name = big ? format : shortRef;
  const left = dots.filter((d) => d.book <= 39 || d.book > 66), right = dots.filter((d) => d.book >= 40 && d.book <= 66);
  const b = Math.max(big ? 120 : 52, (Math.max(left.length, right.length) - 1) * row / 2);
  const H = 2 * b + 2 * pad + 8, cy = H / 2;
  const svg = wrap.createSvg("svg", { cls: big ? ["pi-star", "pi-star-big"] : "pi-star",
    attr: { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-roledescription": "connections" } });
  // Tooltips via <title>: Obsidian's aria-label tooltips assume HTML elements (isShown) and throw on SVG.
  const tip = (el, text) => { el.createSvg("title").textContent = text; };
  tip(svg, `Connections for ${format(focus)}: ${plural(dots.length, "linked passage")}`);
  const place = (side, list) => list.map((d, i) => {
    const y = list.length === 1 ? cy : cy - b + (2 * b * i) / (list.length - 1);
    const t = (y - cy) / (b / 0.9);
    return { d, side, x: cx + side * a * Math.sqrt(Math.max(0, 1 - t * t)), y };
  });
  const pts = [...place(-1, left), ...place(1, right)];
  const width = (n) => (big ? 1.3 : 1) * (n >= 4 ? 4.5 : n === 3 ? 3.5 : n === 2 ? 2.5 : 1.2);
  const classes = (str) => str.split(" ").filter(Boolean);
  const kind = (book) => (book > 66 ? "pi-star-x" : book >= 40 ? "pi-star-nt" : "pi-star-ot");

  const lines = svg.createSvg("g");
  const nodes = svg.createSvg("g");
  for (const p of pts) {
    const n = p.d.notes.length;
    const selected = st.sel === p.d.key;
    const off = !!aside?.has(p.d);
    const g = lines.createSvg("g", { cls: classes(`pi-star-link ${kind(p.d.book)}` + (selected ? " is-selected" : "") + (n < 2 && showAll ? " is-thin" : "") + (off ? " is-aside" : "")) });
    tip(g, `${format(focus)} and ${format(p.d.ref)}: ${plural(n, "note")}` + (off ? " (set aside; right-click to restore)" : ""));
    if (aside) g.addEventListener("contextmenu", (evt) => aside.menu(evt, p.d));
    const xy = { x1: cx, y1: cy, x2: p.x, y2: p.y };
    g.createSvg("line", { cls: "pi-star-line", attr: { ...xy, "stroke-width": width(n) } });
    g.createSvg("line", { cls: "pi-star-hit", attr: { ...xy, "stroke-width": 10 } });
    g.addEventListener("click", () => { st.sel = selected ? null : p.d.key; opts.rerender(); });

    const can = p.d.book <= 66;
    const node = nodes.createSvg("g", { cls: classes(`pi-star-node ${kind(p.d.book)}` + (selected ? " is-selected" : "") + (can ? "" : " is-fixed") + (off ? " is-aside" : "")) });
    tip(node, (can ? `${format(p.d.ref)}: ${plural(n, "note")}. Click to put it in the centre.` : `${format(p.d.ref)}: ${plural(n, "note")}`)
      + (off ? " Set aside; right-click to restore." : " Right-click to set aside."));
    if (aside) node.addEventListener("contextmenu", (evt) => aside.menu(evt, p.d));
    node.createSvg("circle", { attr: { cx: p.x, cy: p.y, r: (big ? 4 : 3) + Math.min(n, 4) * 0.8 } });
    const text = node.createSvg("text", { cls: "pi-star-text", attr: { x: p.x + p.side * (big ? 10 : 8), y: p.y, "text-anchor": p.side < 0 ? "end" : "start" } });
    text.textContent = name(p.d.ref);
    node.addEventListener("click", () => {
      if (can) go(p.d.ref);
      else { st.sel = selected ? null : p.d.key; opts.rerender(); }
    });
    opts.wireVerse?.(node, { label: format(p.d.ref), ref: p.d.ref });
  }
  const c = nodes.createSvg("g", { cls: "pi-star-centre" });
  c.createSvg("circle", { attr: { cx, cy, r: big ? 9 : 7 } });
  const ct = c.createSvg("text", { cls: "pi-star-text", attr: { x: cx, y: cy + (big ? 26 : 21), "text-anchor": "middle" } });
  ct.textContent = name(focus);
  opts.wireVerse?.(c, { label: format(focus), ref: focus });
}

// The verse star in its own tab: wider, full book names, a box to centre any verse. Opened
// from the Map star's "Open larger" button or the command. Keeps its centre and Back list
// across restarts (view state).
class StarView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.st = { focus: null, history: [], sel: null, all: false };
  }
  getViewType() { return STAR_VIEW; }
  getDisplayText() { return this.st.focus ? `Connections: ${shortRef(this.st.focus)}` : "Connections"; }
  getIcon() { return "orbit"; }
  getState() { return { focus: this.st.focus, history: this.st.history }; }
  async setState(state, result) {
    if (state?.focus) this.st = { focus: state.focus, history: state.history || [], sel: null, all: false };
    await super.setState(state, result);
    this.render();
    this.saved(false);
  }
  async onOpen() { this.render(); }

  render() {
    const el = this.contentEl;
    el.empty();
    el.addClass("passage-index", "pi-star-view");
    const ask = el.createDiv({ cls: "pi-star-ask" });
    const input = ask.createEl("input", { type: "text", attr: { placeholder: "Centre on a verse, e.g. Dan 7:13", "aria-label": "Centre on a verse" } });
    const msg = ask.createSpan({ cls: "pi-star-ask-msg" });
    input.addEventListener("keydown", (evt) => {
      if (evt.key !== "Enter" || evt.isComposing) return;
      const r = this.plugin.reader.parse(input.value.trim())[0];
      if (!r || r.v1 == null || r.book > 66) { msg.setText("Type a Bible verse or verses, e.g. Dan 7:13 or Zech 12:10–14."); return; }
      const ref = { book: r.book, bookName: r.bookName, c1: r.c1, v1: r.v1, c2: r.c2, v2: r.v2 };
      if (this.st.focus) this.st.history.push(this.st.focus);
      Object.assign(this.st, { focus: ref, sel: null, all: false });
      this.changed();
    });
    if (!this.plugin.ready) { el.createDiv({ cls: "pi-empty", text: "Building index…" }); return; }
    if (!this.st.focus) { el.createDiv({ cls: "pi-empty", text: "Type a verse above, or pick a verse in the pane's Map and click Open larger." }); return; }
    const pane = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view;
    drawVerseStar(el.createDiv({ cls: "pi-star-wrap" }), this.plugin, this.st, {
      big: true, file: null, hoverParent: this,
      rerender: () => this.render(),
      onRecentre: () => this.saved(),
      // The verse pop-up belongs to the pane; Ctrl-hover works while the pane is open.
      wireVerse: typeof pane?.wireVerse === "function" ? (node, g) => pane.wireVerse(node, g) : null,
    });
  }

  // New centre: redraw, and update the tab title and saved state.
  changed() { this.render(); this.saved(); }
  saved(save = true) {
    this.leaf.updateHeader?.();
    this.titleEl?.setText(this.getDisplayText());
    if (save) this.app.workspace.requestSaveLayout?.();
  }
}

const mapAbbr = (book) => MAP_ABBR[book - 1] || BOOK_NAME[book] || `Book ${book}`;

// One note row in the Map (click opens it at the reference; hover previews it).
function mapNoteItem(list, plugin, opts, n, tag, sub) {
  const item = list.createDiv({ cls: "pi-item" + (opts.file?.path === n.path ? " is-about" : "") });
  const top = item.createDiv({ cls: "pi-item-top" });
  top.createSpan({ cls: "pi-name", text: n.path.split("/").pop().replace(/\.md$/, "") });
  const meta = top.createSpan({ cls: "pi-meta" });
  if (plugin.isTopic(n.path)) meta.createSpan({ cls: "pi-tag pi-topic", text: "topic" });
  if (tag) meta.createSpan({ cls: "pi-tag", text: tag });
  meta.createSpan({ cls: "pi-folder", text: n.path.includes("/") ? n.path.split("/")[0] : "/" });
  if (sub) item.createDiv({ cls: "pi-also-refs", text: sub });
  item.addEventListener("click", () => plugin.openResult(n.path, n.line, n.col, n.refText));
  item.addEventListener("mouseover", (event) => {
    plugin.app.workspace.trigger("hover-link", { event, source: VIEW_TYPE, hoverParent: opts.hoverParent, targetEl: item,
      linktext: n.path, sourcePath: opts.file?.path || "", state: n.line >= 0 ? { scroll: n.line } : undefined });
  });
}

// "Also cited with": the other chapters the notes on this chapter / verse cite, as chips
// ("Dan 7 · 2"). Click a chip for the notes behind it. state.also = { focus, key, all }.
const ALSO_SHOWN = 12;
function drawAlsoCited(wrap, plugin, state, opts, focus) {
  const fkey = `${focus.book}:${focus.c}:${focus.v ?? ""}`;
  if (state.also?.focus !== fkey) state.also = { focus: fkey, key: null, all: false };
  const st = state.also;
  const t = plugin.settings;
  const a = alsoCited(plugin.index, focus, { broadChapters: t.broadChapters || 2, skip: plugin.rabbitPath(),
    isHub: (p) => plugin.isHub(p), isTopic: (p) => plugin.isTopic(p),
    hubKey: `${plugin.hubKey()}|${t.topicProperty}=${(t.topicValues || []).join(",")}|${(t.topicFolders || []).join(",")}` });
  if (!a.notes) return;
  const here = `${mapAbbr(focus.book)} ${focus.c}${focus.v ? `:${focus.v}` : ""}`;
  const head = wrap.createDiv({ cls: "pi-map-label pi-also-head", text: `Notes on ${here} also cite` });
  head.setAttr("aria-label", `Other chapters cited by the ${plural(a.notes, "note")} on ${here}. Number = how many of those notes.`);
  if (!a.entries.length) { wrap.createDiv({ cls: "pi-none", text: `The ${plural(a.notes, "note")} on ${here} cite nothing else.` }); return; }
  const chips = wrap.createDiv({ cls: "pi-also" });
  const shown = st.all ? a.entries : a.entries.slice(0, ALSO_SHOWN);
  for (const x of shown) {
    const key = `${x.book}:${x.c}`;
    const label = `${mapAbbr(x.book)} ${x.c}`;
    const chip = chips.createSpan({ cls: "pi-also-chip" + (st.key === key ? " is-selected" : ""),
      attr: { "aria-label": `${plural(x.notes.length, "note")} on ${here} also cite ${BOOK_NAME[x.book] || label} ${x.c}` } });
    chip.createSpan({ text: label });
    chip.createSpan({ cls: "pi-also-n", text: String(x.notes.length) });
    chip.addEventListener("click", () => { st.key = st.key === key ? null : key; opts.rerender(); });
    opts.wireVerse?.(chip, { label: `${BOOK_NAME[x.book] || label} ${x.c}`, ref: { book: x.book, bookName: BOOK_NAME[x.book], c1: x.c, v1: null, c2: x.c, v2: null } });
  }
  if (a.entries.length > ALSO_SHOWN) {
    const more = chips.createSpan({ cls: "pi-also-chip pi-also-more", text: st.all ? "Fewer" : `+${a.entries.length - ALSO_SHOWN} more` });
    more.addEventListener("click", () => { st.all = !st.all; opts.rerender(); });
  }
  const sel = st.key && a.entries.find((x) => `${x.book}:${x.c}` === st.key);
  if (!sel) return;
  wrap.createDiv({ cls: "pi-map-label", text: `${here} and ${mapAbbr(sel.book)} ${sel.c} — ${plural(sel.notes.length, "note")}` });
  const list = wrap.createDiv({ cls: "pi-list" });
  for (const n of sel.notes) mapNoteItem(list, plugin, opts, n, null, n.refs.join(", "));
}

function legend(wrap) {
  const l = wrap.createDiv({ cls: "pi-map-legend" });
  for (const [lv, t] of [[0, "0"], [1, "1"], [2, "2–3"], [3, "4+"]]) {
    const k = l.createSpan({ cls: "pi-map-key" });
    k.createSpan({ cls: `pi-map-swatch pi-lv${lv}` });
    k.appendText(t);
  }
  const d = l.createSpan({ cls: "pi-map-key" });
  d.createSpan({ cls: "pi-map-swatch has-dot" }).createSpan({ cls: "pi-map-dot" });
  d.appendText("main passage");
  const m = l.createSpan({ cls: "pi-map-key" });
  m.createSpan({ cls: "pi-map-swatch is-mine" });
  m.appendText("this note");
}

// `pi-map` code block: a live map in a note. The block's text names the book, optionally a
// chapter ("Revelation" or "Revelation 1"). It redraws when the index changes.
class MapBlock extends MarkdownRenderChild {
  constructor(el, plugin, source, sourcePath) {
    super(el);
    this.plugin = plugin;
    this.sourcePath = sourcePath;
    const text = source.trim().split("\n")[0].trim();
    const r = text && (plugin.reader.parse(text)[0] || plugin.reader.parse(`${text} 1`)[0]);
    const chapterGiven = r && /\d\s*$/.test(text) && plugin.reader.parse(text)[0];
    this.state = r ? { book: r.book, chapter: chapterGiven ? r.c1 : null, verse: null, picking: false } : null;
    this.home = this.state && { ...this.state };
    this.text = text;
  }
  onload() { this.plugin.mapBlocks.add(this); this.render(); }
  onunload() { this.plugin.mapBlocks.delete(this); }
  render() {
    const el = this.containerEl;
    el.empty();
    el.addClass("passage-index", "pi-map-block");
    if (!this.state) { el.createDiv({ cls: "pi-empty", text: `pi-map: name a book, e.g. "Revelation" (got "${this.text}").` }); return; }
    if (!this.plugin.ready) { el.createDiv({ cls: "pi-empty", text: "Building index…" }); return; }
    const f = this.plugin.app.vault.getAbstractFileByPath(this.sourcePath);
    drawMap(el, this.plugin, this.state, { file: f instanceof TFile ? f : null, rerender: () => this.render(), hoverParent: this, home: this.home, block: true });
  }
}

class PassagePane extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.openState = new Map(); // remember which groups the user opened/closed, per note
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "Passage Index"; }
  getIcon() { return "book-open-text"; }
  async onOpen() {
    // Verse pop-up: Ctrl pressed while already over a passage label shows it; Esc closes it.
    const isMod = (evt) => evt.key === "Control" || evt.key === "Meta";
    // Keys and outside clicks are heard on the window the pane is in, which may be a pop-out
    // window (bug 6); they move with the pane when it's dragged to another window.
    this.winHandlers = {
      keydown: (evt) => {
        if (evt.key === "Escape") this.hideVerse();
        else if (isMod(evt) && this.plugin.settings.versePopup && this.verseHover && !this.versePop) {
          this.showVerse(this.verseHover.label, this.verseHover.g);
        }
      },
      // Optional: releasing Ctrl closes the pop-up, unless the pointer is on it (reading, scrolling).
      keyup: (evt) => {
        const p = this.versePop;
        if (isMod(evt) && p && this.plugin.settings.closeOnCtrlRelease && !this.verseMenuOpen && !p.el.matches(":hover")) this.hideVerse();
      },
      // A click anywhere outside the pop-up (and its menu) closes it.
      mousedown: (evt) => {
        const p = this.versePop;
        // The header's main passage toggles the pop-up on click, so leave that click to it.
        if (p && !this.verseMenuOpen && !p.el.contains(evt.target) && !(p.label.matches(".pi-main-ref") && p.label.contains(evt.target))) this.hideVerse();
      },
    };
    this.bindWindow(this.containerEl.win || window);
    if (typeof this.containerEl.onWindowMigrated === "function") {
      this.register(this.containerEl.onWindowMigrated((win) => { this.hideVerse(); this.bindWindow(win); }));
    }
    this.registerDomEvent(this.contentEl, "scroll", () => this.hideVerse(), { capture: true });
    this.render();
  }
  async onClose() { this.hideVerse(); this.bindWindow(null); }

  // Move the key and click listeners to `win` (null: just remove them).
  bindWindow(win) {
    const h = this.winHandlers;
    if (!h || this.keyWin === win) return;
    if (this.keyWin) {
      this.keyWin.removeEventListener("keydown", h.keydown);
      this.keyWin.removeEventListener("keyup", h.keyup);
      this.keyWin.document.removeEventListener("mousedown", h.mousedown);
    }
    this.keyWin = win;
    if (win) {
      win.addEventListener("keydown", h.keydown);
      win.addEventListener("keyup", h.keyup);
      win.document.addEventListener("mousedown", h.mousedown);
    }
  }

  // The Map's starting point for a note: its main passage's book (or the book it cites first).
  // Only when the note changes, so the Map keeps its place while you stay on one note.
  mapFor(file) {
    if (this.mapFile === file.path) return;
    this.mapFile = file.path;
    const e = this.plugin.index.files.get(file.path);
    const r = e?.main.find((x) => x.book <= 66) || e?.refs.find((x) => x.book <= 66);
    this.mapState = { book: r?.book || this.mapState?.book || 1, chapter: null, verse: null, picking: false };
    this.mapHome = { book: this.mapState.book, chapter: null };
  }

  // "Show in Map" (right-click in Index, Rabbit trails and Gaps): the Map tab, opened at a passage's first verse, so its notes
  // and verse star show. The Map's home button still goes back to the note's own book.
  async showInMap(ref) {
    const file = this.app.workspace.getActiveFile();
    if (file) this.mapFor(file);
    this.mapState = { book: ref.book, chapter: ref.c1, verse: ref.v1 ?? null, picking: false };
    this.plugin.settings.paneTab = "map";
    await this.plugin.saveSettings();
    this.render();
  }

  // The Map tab. Follows reading: opening another note moves the map to that note's main
  // passage book (or the book it cites first); the book picker shows any other book.
  renderMap(el, file) {
    this.mapFor(file);
    drawMap(el, this.plugin, this.mapState, { home: this.mapHome,
      file, hoverParent: this,
      rerender: () => this.render(),
      wireVerse: (cell, g) => this.wireVerse(cell, g),
    });
  }

  render() {
    const el = this.contentEl;
    this.hideVerse();
    this.verseHover = null;
    el.empty();
    el.addClass("passage-index");
    const file = this.app.workspace.getActiveFile();

    if (!this.plugin.ready) {
      const p = this.plugin.progress;
      el.createDiv({ cls: "pi-empty", text: p ? `Building index… ${p.done} of ${p.total} notes` : "Building index…" });
      const again = el.createEl("button", { text: "Rebuild now" });
      again.addEventListener("click", () => this.plugin.buildIndex());
      return;
    }
    if (!file || file.extension !== "md") { el.createDiv({ cls: "pi-empty", text: "Open a note to see related passages." }); return; }

    const head = el.createDiv({ cls: "pi-head" });
    const titleRow = head.createDiv({ cls: "pi-title-row" });
    const main = this.plugin.index.mainLabels(file.path);
    if (file.path !== this.verseFor) { this.verseOpen = false; this.verseFor = file.path; this.citeFilter = null; }
    // A note in an excluded folder isn't read at all, so "no references" would mislead.
    const excludedBy = this.plugin.excludedBy(file.path);
    if (excludedBy || !main.length) titleRow.createDiv({ cls: "pi-title", text: file.basename });
    if (excludedBy) head.createDiv({ cls: "pi-sub", text: excludedBy.obsidian ? `In Obsidian's Excluded files (${excludedBy.entry})` : `In an excluded folder (${excludedBy.entry})` });
    else if (main.length) {
      // The main passage is the title (big and bold), the note's name small under it. Click the
      // passage to read it in the pane; Ctrl+hover still shows the pop-up.
      const refs = this.plugin.index.files.get(file.path)?.main || [];
      const title = titleRow.createDiv({ cls: "pi-title pi-ref-title" });
      main.forEach((m, i) => {
        if (i) title.appendText("; ");
        const ref = refs.find((r) => format(r) === m);
        const span = title.createSpan({ cls: "pi-ref-title-ref", text: m, attr: { "aria-label": this.verseOpen ? "Hide the text" : "Show the text" } });
        if (ref && this.plugin.settings.versePopup) this.wireVerse(span, { label: m, ref });
        span.addEventListener("click", () => { this.verseOpen = !this.verseOpen; this.render(); });
      });
      head.createDiv({ cls: "pi-sub pi-note-name", text: file.basename });
      if (this.verseOpen) for (const r of refs) this.renderVerseInline(head, r);
    }
    else if (this.plugin.isTopic(file.path) || this.plugin.isHub(file.path)) head.createDiv({ cls: "pi-sub", text: this.plugin.isTopic(file.path) ? "Topic note" : "Index note" });
    else {
      // A passage note needs a main passage for "about", Gaps, Intertexts and Connections.
      const sub = head.createDiv({ cls: "pi-sub pi-no-main" });
      sub.appendText("No main passage. ");
      const set = sub.createEl("a", { text: "Set main passage…", href: "#",
        attr: { "aria-label": "The passage this note is about. Without one, it can't count as a note on any passage." } });
      set.addEventListener("click", (evt) => { evt.preventDefault(); this.plugin.setMainPassage(file); });
    }
    const ignored = this.plugin.index.ignoredFor(file.path);
    if (ignored.length) head.createDiv({ cls: "pi-sub pi-ignored", text: `Ignoring: ${ignored.join("; ")}` });
    this.renderNav(titleRow);

    // Index | Map | Rabbit trails tabs (the last one used is remembered).
    const tab = ["map", "rabbit", "gaps"].includes(this.plugin.settings.paneTab) ? this.plugin.settings.paneTab : "index";
    const tabs = head.createDiv({ cls: "pi-tabs" });
    const nRabbit = this.plugin.index.parkedAll(this.plugin.rabbitPath()).length;
    for (const [id, text] of [["index", "Index"], ["map", "Map"], ["rabbit", "Rabbit trails"], ["gaps", "Gaps"]]) {
      const t = tabs.createDiv({ cls: "pi-tab" + (tab === id ? " is-active" : ""), text });
      if (id === "gaps") t.setAttr("aria-label", "Passages your notes cite that have no note of their own");
      if (id === "rabbit" && nRabbit) t.createSpan({ cls: "pi-tab-count", text: String(nRabbit) });
      t.addEventListener("click", async () => {
        if (tab === id) { if (id === "map") { this.mapFile = null; this.render(); } return; }
        this.plugin.settings.paneTab = id;
        await this.plugin.saveSettings();
        this.render();
      });
    }
    if (tab === "map") { this.renderMap(el, file); return; }
    if (tab === "rabbit") { this.renderRabbitTab(el, file); return; }
    if (tab === "gaps") { this.renderGapsTab(el, file); return; }

    if (excludedBy) {
      const msg = el.createDiv({ cls: "pi-empty" });
      msg.appendText(excludedBy.obsidian
        ? `This note matches ${excludedBy.entry} in Obsidian's Excluded files (Settings → Files and links), so Passage Index doesn't read it, and it doesn't appear in other notes' results. `
        : `This note is in an excluded folder (${excludedBy.entry}), so Passage Index doesn't read it, and it doesn't appear in other notes' results. `);
      const link = msg.createEl("a", { text: excludedBy.obsidian ? "Passage Index settings" : "Change excluded folders", href: "#" });
      link.addEventListener("click", (evt) => { evt.preventDefault(); this.plugin.openSettings("index"); });
      return;
    }

    // Broad matches ("Mark 1–8") and chapter-only mentions ("Matthew 24" under Matt 24:3)
    // can be hidden, in the passage groups and in Topics alike.
    const hideBroad = this.hideBroad ?? this.plugin.settings.hideBroad;
    const hideChapter = hideBroad && this.plugin.settings.hideChapter;
    const isHidden = (n) => (hideBroad && n.broad) || (hideChapter && n.chapterOnly);

    // Worked out only here, for the Index tab, and once: Topics reuses it (bug 8).
    const groups = this.plugin.index.groupsFor(file.path);
    // The rabbit-trails note has its own section, so it isn't listed under each passage too.
    const rabbit = this.plugin.rabbitPath();
    if (file.path !== rabbit) for (const g of groups) g.notes = g.notes.filter((n) => n.path !== rabbit);

    this.renderCites(el, file);
    this.renderRabbitTrails(el, file);
    // Either section can be turned off in the Pane settings.
    if (this.plugin.settings.showIntertexts !== false) this.renderIntertexts(el, file);
    if (this.plugin.settings.showTopics !== false) this.renderTopics(el, file, isHidden, groups);
    // A chip in "This note cites" narrows the passage groups to that chapter (and opens them).
    const cf = this.citeFilter;
    // Dimmed passages (pi-dim-passages) fold into a "Dimmed" section at the end.
    const pdims = this.plugin.dimmedPassages(file);
    const isDimGroup = (g) => !g.isMain && pdims.some((d) => covers(d, g.ref));
    const inCf = (g) => !cf || (g.ref.book === cf.book && g.ref.c1 <= cf.c && cf.c <= g.ref.c2);
    const dimGroups = groups.filter((g) => isDimGroup(g) && inCf(g));
    const shownGroups = groups.filter((g) => !isDimGroup(g) && inCf(g));

    if (!groups.length) { el.createDiv({ cls: "pi-empty", text: "No scripture references in this note." }); return; }

    // Collapse all / Expand all cover the Rabbit trails, Intertexts and Topics sections too.
    const dets = [...el.querySelectorAll("details.pi-rabbit, details.pi-intertexts, details.pi-topics")];
    const setAll = (open, except) => { for (const d of dets) if (d !== except && !(except && d.contains(except))) d.open = open; };
    const tools = titleRow.createDiv({ cls: "pi-tools" });
    const btn = (icon, label, fn) => {
      const b = tools.createDiv({ cls: "clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.addEventListener("click", fn);
    };
    btn("chevrons-down-up", "Collapse all", () => setAll(false));
    btn("chevrons-up-down", "Expand all", () => setAll(true));
    btn(hideBroad ? "filter" : "filter-x", hideBroad ? "Show hidden matches" : "Hide broad matches and chapter mentions",
      () => { this.hideBroad = !hideBroad; this.render(); });

    const remembered = this.openState.get(file.path) || {};
    const remember = (det, key) => {
      det.addEventListener("toggle", () => {
        const st = this.openState.get(file.path) || {};
        st[key] = det.open;
        this.openState.set(file.path, st);
      });
    };
    const dims = this.plugin.dimEntries(file);
    // Passages no other note cites (the 0s), for "Dim all ... with no other notes".
    const emptyRefs = groups.filter((g) => !g.isMain && !isDimGroup(g) && !g.notes.some((n) => !isHidden(n))).map((g) => g.ref);
    const renderGroup = (parent, g, gDim) => {
      // Hidden matches are counted so the group can offer to show them.
      const nBroad = hideBroad ? g.notes.filter((n) => n.broad).length : 0;
      const nChapter = hideChapter ? g.notes.filter((n) => n.chapterOnly && !n.broad).length : 0;
      const hidden = nBroad + nChapter;
      if (hidden) g.notes = g.notes.filter((n) => !isHidden(n));
      // Notes about this passage (their main passage overlaps it), for the icon in the header.
      const abouts = g.isMain ? [] : g.notes.filter((n) => n.about);
      // Dimmed rows (pi-dim here, or pi-mute in the note) go last, faded, and aren't counted.
      const why = new Map(g.notes.map((n) => [n, this.plugin.dimReason(dims, n.path, g.ref)]));
      const dimmed = g.notes.filter((n) => why.get(n));
      if (dimmed.length) g.notes = g.notes.filter((n) => !why.get(n));
      const det = parent.createEl("details", { cls: "pi-group" + (g.isMain ? " is-main" : "") + (g.notes.length || dimmed.length ? "" : " is-empty") + (gDim ? " is-dimmed" : "") });
      dets.push(det);
      // A chip filter opens the groups, but folding one sticks (kept apart from the normal state).
      const fkey = this.citeFilter ? "cf:" + g.key : g.key;
      det.open = this.citeFilter ? (remembered[fkey] ?? true) : (remembered[fkey] ?? g.open);
      remember(det, fkey);
      const sum = det.createEl("summary");
      setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
      const label = sum.createSpan({ cls: "pi-passage", text: g.label });
      // Clicking the passage itself shows it in this note (and opens the group);
      // the chevron and the rest of the header still open and close it.
      const nPlaces = this.plugin.index.placesIn(file.path, g.ref).length;
      if (nPlaces) {
        label.addClass("is-jump");
        label.setAttr("aria-label", nPlaces > 1 ? `Show in this note (${nPlaces} places; click again for the next)` : "Show in this note");
        label.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          if (!det.open) det.open = true;
          this.plugin.showInNote(file, g);
        });
      }
      this.wireVerse(label, g);
      // A note icon when you have a note about this passage: click to open it (a list if several).
      if (abouts.length) {
        sum.addClass("has-about");
        const nm = (p) => p.split("/").pop().replace(/\.md$/, "");
        const tip = abouts.length === 1 ? `Your note on it: ${nm(abouts[0].path)}. Click to open.` : `${abouts.length} notes on it. Click to choose.`;
        const icon = sum.createSpan({ cls: "clickable-icon pi-about-icon", attr: { "aria-label": tip } });
        setIcon(icon, abouts.length === 1 ? "file-text" : "files");
        icon.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          if (abouts.length === 1) { this.plugin.openResult(abouts[0].path, -1); return; }
          const menu = new Menu();
          for (const n of abouts) menu.addItem((i) => i.setTitle(nm(n.path)).setIcon("file-text").onClick(() => this.plugin.openResult(n.path, -1)));
          menu.showAtMouseEvent(evt);
        });
      }
      const countTip = [hidden ? hiddenText(nChapter, nBroad) : "", dimmed.length ? `${dimmed.length} dimmed` : ""].filter(Boolean).join(", ");
      sum.createSpan({ cls: "pi-count", text: String(g.notes.length),
        attr: countTip ? { "aria-label": countTip } : {} });
      // × (on hover): dim or hide this passage; on a dimmed passage, the eye undims it.
      if (!g.isMain) {
        const x = sum.createSpan({ cls: "clickable-icon pi-dim-btn pi-group-dim",
          attr: { "aria-label": gDim ? "Dimmed in this note. Click to undim." : "Dim or hide…" } });
        setIcon(x, gDim ? "eye" : "x");
        x.addEventListener("click", (evt) => {
          evt.preventDefault();
          evt.stopPropagation();
          if (gDim) this.plugin.setPassageDim(file, [g.ref], false);
          else {
            const menu = new Menu();
            this.passageDimItems(menu, g, file, false, emptyRefs);
            menu.showAtMouseEvent(evt);
          }
        });
      }
      sum.addEventListener("contextmenu", (evt) => {
        evt.preventDefault();
        this.groupMenu(evt, g, det, setAll, file, gDim, emptyRefs);
      });

      const list = det.createDiv({ cls: "pi-list" });
      // About-only (setting): other passages' groups list their about notes; the rest fold.
      const ukey = file.path + "|" + g.key;
      const foldOpts = { on: this.plugin.settings.aboutOnly !== false, isMain: g.isMain };
      const f = foldGroup(g.notes, dimmed, { ...foldOpts, open: !!this.unfolded?.has(ukey) });
      for (const n of f.shown) this.renderNote(list, n, file, g);
      for (const n of f.shownDimmed) this.renderNote(list, n, file, g, why.get(n));
      if (f.folded) {
        const more = list.createDiv({ cls: "pi-none pi-broad pi-fold", text: foldText(f.folded, f.foldedDimmed),
          attr: { "aria-label": "These notes cite this passage. They're also listed in the pane of the note about it." } });
        more.addEventListener("click", () => { (this.unfolded ||= new Set()).add(ukey); this.render(); });
      } else if (this.unfolded?.has(ukey) && foldGroup(g.notes, dimmed, foldOpts).folded) {
        const less = list.createDiv({ cls: "pi-none pi-broad pi-fold", text: "show fewer" });
        less.addEventListener("click", () => { this.unfolded.delete(ukey); this.render(); });
      }
      if (!g.notes.length && !dimmed.length) {
        const none = list.createDiv({ cls: "pi-none" });
        // The note being read is already the note on this passage: nothing to start.
        if ((this.plugin.index.files.get(file.path)?.main || []).some((m) => covers(m, g.ref))) none.appendText("No other notes yet.");
        else {
          none.appendText("No other notes yet. ");
          const start = none.createEl("a", { cls: "pi-start-note", text: "Start a note", href: "#", attr: { "aria-label": `Start a note on ${g.label}` } });
          start.addEventListener("click", (evt) => { evt.preventDefault(); this.plugin.startNote(g.ref, file); });
        }
      }
      if (hidden) {
        const more = list.createDiv({ cls: "pi-none pi-broad", text: `${hiddenText(nChapter, nBroad)} — show` });
        more.addEventListener("click", () => { this.hideBroad = false; this.render(); });
      }
    };

    // Group by section (setting): passages in the same section of the chosen translation go
    // under its heading. The main passage stays first; a passage alone in its section, or
    // before the book's first heading, stays as it is (the heading is its tooltip).
    const secId = this.plugin.settings.sectionsFrom;
    const secBible = secId ? this.plugin.sectionsCache(secId) : null;
    if (secId && secBible === undefined) this.plugin.loadSections(secId).then(() => this.render());
    if (cf) {
      const bar = el.createDiv({ cls: "pi-cite-filter" });
      bar.appendText(`Showing ${plural(shownGroups.length, "passage")} in ${BOOK_NAME[cf.book] || ""} ${cf.c} · `);
      const all = bar.createEl("a", { text: "show all", href: "#" });
      all.addEventListener("click", (evt) => { evt.preventDefault(); this.citeFilter = null; this.render(); });
    }
    if (!secBible || cf) { for (const g of shownGroups) renderGroup(el, g); }
    else {
      const buckets = [];
      const byKey = new Map();
      for (const g of shownGroups) {
        const s = !g.isMain && g.ref.book <= 66 ? sectionOf(secBible, g.ref) : null;
        const key = s && `sec:${s.book}:${s.c1}:${s.v1}`;
        if (s && byKey.has(key)) { byKey.get(key).groups.push(g); continue; }
        const b = { s, key, groups: [g] };
        buckets.push(b);
        if (s) byKey.set(key, b);
      }
      for (const b of buckets) {
        if (!b.s || b.groups.length < 2) {
          for (const g of b.groups) renderGroup(el, g);
          if (b.s) {
            // One tooltip (Obsidian's): section name on top of any "Show in this note" text.
            const lab = el.lastElementChild?.querySelector(".pi-passage");
            const was = lab?.getAttr("aria-label");
            lab?.setAttr("aria-label", was ? `Section: ${b.s.title}
${was}` : `Section: ${b.s.title}`);
          }
          continue;
        }
        const s = b.s;
        const det = el.createEl("details", { cls: "pi-section" });
        dets.push(det);
        det.open = remembered[b.key] ?? false;
        remember(det, b.key);
        const sum = det.createEl("summary");
        setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
        const t = sum.createSpan({ cls: "pi-section-title" });
        t.createSpan({ text: s.title });
        const name = BOOK_NAME[s.book] || "";
        const range = s.c1 === s.c2 ? `${s.c1}:${s.v1}–${s.v2}` : `${s.c1}:${s.v1}–${s.c2}:${s.v2}`;
        t.createSpan({ cls: "pi-section-range", text: ` ${name} ${range}` });
        const count = sum.createSpan({ cls: "pi-count", text: String(b.groups.length) });
        const inner = det.createDiv({ cls: "pi-section-list" });
        for (const g of b.groups) renderGroup(inner, g);
        // After renderGroup, which drops the hidden (broad / chapter-only) matches. A note
        // under several of the section's passages counts once.
        const n = new Set(b.groups.flatMap((g) => g.notes.map((x) => x.path))).size;
        count.setAttr("aria-label", `${b.groups.length} passages in this section${n ? `, ${plural(n, "note")}` : ""}`);
      }
    }
    if (dimGroups.length) {
      const det = el.createEl("details", { cls: "pi-dimmed-groups" });
      dets.push(det);
      det.open = remembered["dimmed-groups"] ?? false;
      remember(det, "dimmed-groups");
      const sum = det.createEl("summary");
      setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
      sum.createSpan({ cls: "pi-passage", text: "Dimmed" });
      sum.createSpan({ cls: "pi-count", text: String(dimGroups.length),
        attr: { "aria-label": `Passages dimmed in this note (${PDIM_KEY} in its properties)` } });
      const inner = det.createDiv({ cls: "pi-section-list" });
      for (const g of dimGroups) renderGroup(inner, g, true);
    }
    if (this.plugin.lastBuild) el.createDiv({ cls: "pi-foot", text: `Index: ${this.plugin.lastBuild}` });
  }

  // Dim / hide choices for a passage group (its × button and right-click menu).
  // emptyRefs: passages no other note cites, offered all at once.
  passageDimItems(menu, g, file, gDim, emptyRefs) {
    if (gDim) menu.addItem((i) => i.setTitle(`Undim ${g.label}`).setIcon("eye").onClick(() => this.plugin.setPassageDim(file, [g.ref], false)));
    else menu.addItem((i) => i.setTitle(`Dim ${g.label} in this note`).setIcon("eye-off").onClick(() => this.plugin.setPassageDim(file, [g.ref], true)));
    if (!gDim && emptyRefs?.length > 1) menu.addItem((i) => i.setTitle(`Dim all ${emptyRefs.length} passages with no other notes`).setIcon("eye-off").onClick(() => this.plugin.setPassageDim(file, emptyRefs, true)));
    menu.addItem((i) => i.setTitle(`Hide ${g.label} (ignore in this note)`).setIcon("x").onClick(() => this.plugin.setIgnored(file, [g.ref], true)));
  }

  // The main passage's text, in the pane under the title (the pop-up's translation).
  async renderVerseInline(head, ref) {
    const box = head.createDiv({ cls: "pi-verse-inline" });
    const id = this.plugin.settings.bibleTranslation;
    const bible = VALID_ID.test(id || "") ? await this.plugin.loadBible(id) : null;
    if (!bible) { box.setText("Download a translation (Settings → Passage Index → Translations) to read it here."); return; }
    const t = passageText(bible, ref, { chapterVerses: 6, maxVerses: 20 });
    if (!t.ok) { box.setText(t.note); return; }
    const text = box.createDiv();
    for (const x of t.verses) {
      text.createEl("sup", { cls: "pi-verse-num", text: String(x.v) });
      text.appendText(" " + (x.text ?? "").replace(/\t/g, "").replace(/\n/g, " ") + " ");
    }
    if (t.more) box.createDiv({ cls: "pi-faint", text: `… ${t.more} more` });
    box.createDiv({ cls: "pi-faint", text: bible.short || bible.id });
  }

  // This note cites: one chip per chapter the note cites, in Bible order. Click a chip to show
  // only that chapter's passage groups; click it again (or "show all") for all of them.
  renderCites(el, file) {
    const e = this.plugin.index.files.get(file.path);
    if (!e) return;
    const wide = this.plugin.settings.broadChapters || 2;
    const chapters = new Map();
    for (const r of e.refs) {
      if (r.c2 - r.c1 + 1 > wide) continue;
      for (let c = r.c1; c <= r.c2; c++) {
        const k = `${r.book}:${c}`;
        if (!chapters.has(k)) chapters.set(k, { book: r.book, c, n: 0 });
        chapters.get(k).n++;
      }
    }
    if (chapters.size < 2) return;
    const wrap = el.createDiv({ cls: "pi-cites" });
    wrap.createDiv({ cls: "pi-cites-head", text: `This note cites · ${plural(chapters.size, "chapter")}` });
    const chips = wrap.createDiv({ cls: "pi-chips" });
    const cf = this.citeFilter;
    for (const ch of [...chapters.values()].sort((a, b) => (a.book - b.book) || (a.c - b.c))) {
      const on = cf && cf.book === ch.book && cf.c === ch.c;
      const chip = chips.createSpan({ cls: "pi-chip" + (on ? " is-active" : ""), text: `${mapAbbr(ch.book)} ${ch.c}`,
        attr: { "aria-label": `${BOOK_NAME[ch.book] || ""} ${ch.c}: cited ${plural(ch.n, "time")}. Click to show only its passages.` } });
      chip.addEventListener("click", () => {
        this.citeFilter = on ? null : { book: ch.book, c: ch.c };
        const st = this.openState.get(file.path);
        if (st) for (const k of Object.keys(st)) if (k.startsWith("cf:")) delete st[k];
        this.render();
      });
    }
  }

  // Adds a link to `target` under "###### Related" at the top of `file` (made if missing).
  async addToRelated(target, file) {
    const link = this.app.fileManager.generateMarkdownLink(target, file.path);
    let added = false;
    await this.app.vault.process(file, (t) => { const res = addRelatedLink(t, link); added = res.added; return res.text; });
    new Notice(added ? `Added ${target.basename} to Related` : `${target.basename} is already under Related`);
  }

  // One result row: name, tags, the line where the reference sits. file: the note being read
  // (may be null in the passage view).
  // g: the passage group (gives the row its × button); dim: why it's dimmed ("here" / "muted").
  renderNote(list, n, file, g, dim) {
    const item = list.createDiv({ cls: "pi-item" + (n.about ? " is-about" : "") + (dim ? " is-dimmed" : "") });
    const top = item.createDiv({ cls: "pi-item-top" });
    top.createSpan({ cls: "pi-name", text: n.path.split("/").pop().replace(/\.md$/, "") });
    const meta = top.createSpan({ cls: "pi-meta" });
    if (n.about) meta.createSpan({ cls: "pi-tag pi-about", text: "about", attr: { "aria-label": "A note on this passage: its main passage covers it" } });
    if (this.plugin.isTopic(n.path)) meta.createSpan({ cls: "pi-tag pi-topic", text: "topic" });
    // This note already links to it (a link anywhere in the note, as Topics shows).
    const linked = !!(file && this.plugin.linkedPaths(file).has(n.path));
    if (linked) { item.addClass("is-linked"); meta.createSpan({ cls: "pi-tag pi-linked", text: "linked", attr: { "aria-label": "This note already links to it" } }); }
    meta.createSpan({ cls: `pi-tag pi-${n.match}`, text: n.matchLabel, attr: n.matchTip ? { "aria-label": n.matchTip } : {} });
    if (n.otherGroups) meta.createSpan({ cls: "pi-tag pi-multi", text: `+${n.otherGroups}`, attr: { "aria-label": `Also under ${n.otherGroups} other passage(s) in this note` } });
    meta.createSpan({ cls: "pi-folder", text: n.path.includes("/") ? n.path.split("/")[0] : "/" });
    const extra = g && file && n.path !== file.path ? (menu) => this.dimMenuItems(menu, n, file, g, dim) : null;
    if (extra) {
      const x = meta.createSpan({ cls: "clickable-icon pi-dim-btn", attr: { "aria-label": dim === "muted"
        ? "Muted everywhere (pi-mute in its properties). Click to unmute." : dim ? `Dimmed under ${g.label} in this note. Click to undim.` : "Dim…" } });
      setIcon(x, dim ? "eye" : "x");
      x.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (dim === "muted") this.plugin.setMuted(n.path, false);
        else if (dim) this.plugin.setDim(file, n.path, g.ref, false);
        else { const menu = new Menu(); extra(menu); menu.showAtMouseEvent(evt); }
      });
    }
    this.previewLine(item, n);
    this.wireItem(item, n, file, extra);
  }

  // Dim / mute choices for a result row (the × button and the right-click menu).
  dimMenuItems(menu, n, file, g, dim) {
    const name = n.path.split("/").pop().replace(/\.md$/, "");
    if (dim === "here") menu.addItem((i) => i.setTitle(`Undim (under ${g.label})`).setIcon("eye")
      .onClick(() => this.plugin.setDim(file, n.path, g.ref, false)));
    else if (!dim) menu.addItem((i) => i.setTitle(`Dim here (under ${g.label}, in this note)`).setIcon("eye-off")
      .onClick(() => this.plugin.setDim(file, n.path, g.ref, true)));
    if (this.plugin.isMuted(n.path)) menu.addItem((i) => i.setTitle(`Unmute ${name}`).setIcon("volume-2")
      .onClick(() => this.plugin.setMuted(n.path, false)));
    else menu.addItem((i) => i.setTitle(`Mute ${name} everywhere`).setIcon("volume-x")
      .onClick(() => this.plugin.setMuted(n.path, true)));
  }

  // Back / Forward arrows at the start of the title row (across tabs; see historyGo).
  renderNav(titleRow) {
    const nav = createDiv({ cls: "pi-nav" });
    for (const [step, icon, word] of [[-1, "arrow-left", "Back"], [1, "arrow-right", "Forward"]]) {
      const t = this.plugin.historyTarget(step);
      const b = nav.createSpan({ cls: "clickable-icon pi-nav-btn" + (t ? "" : " is-disabled"),
        attr: { "aria-label": t ? `${word} to ${t.file.basename}` : `Nothing to go ${word.toLowerCase()} to` } });
      setIcon(b, icon);
      if (t) b.addEventListener("click", () => this.plugin.historyGo(step));
    }
    titleRow.prepend(nav);
  }

  // Verse pop-up: Ctrl (Cmd on a Mac) + hover a passage label shows its text beside the
  // pane. It stays while the pointer is on the label or the pop-up (so a long passage can
  // be scrolled), and closes on leaving, Esc, scrolling the pane, or a re-render.
  wireVerse(label, g) {
    const mod = (evt) => (evt.ctrlKey || evt.metaKey) && this.plugin.settings.versePopup;
    label.addEventListener("mouseenter", (evt) => {
      this.verseHover = { label, g };
      if (mod(evt)) this.showVerse(label, g);
    });
    label.addEventListener("mousemove", (evt) => {
      if (mod(evt) && this.versePop?.label !== label) this.showVerse(label, g);
    });
    label.addEventListener("mouseleave", () => {
      if (this.verseHover?.label === label) this.verseHover = null;
      this.scheduleHideVerse();
    });
  }

  // sticky: opened from the translation menu or the Download button, where the pointer may
  // not be on the pop-up yet. It stays until the pointer has been on it and left, Esc, or a
  // click elsewhere.
  async showVerse(label, g, id = this.plugin.settings.bibleTranslation, sticky = false) {
    this.hideVerse();
    const pop = label.ownerDocument.body.createDiv({ cls: "pi-verse-popup" });
    this.versePop = { el: pop, label, sticky };
    // Opened in another window (the Connections tab): hear Esc, Ctrl release and outside
    // clicks there too while it's open (bug 26). hideVerse removes them.
    const popWin = label.ownerDocument.defaultView;
    if (popWin && popWin !== this.keyWin && this.winHandlers) {
      const h = this.winHandlers;
      popWin.addEventListener("keydown", h.keydown);
      popWin.addEventListener("keyup", h.keyup);
      popWin.document.addEventListener("mousedown", h.mousedown);
      this.versePop.win = popWin;
    }
    pop.addEventListener("mouseenter", () => { if (this.versePop?.el === pop) this.versePop.sticky = false; });
    // Hide Obsidian's "Show in this note" tooltip while the pop-up is open (styles.css).
    label.ownerDocument.body.addClass("pi-verse-open");
    pop.addEventListener("mouseleave", () => this.scheduleHideVerse());
    const info = translationInfo(id);
    const head = pop.createDiv({ cls: "pi-verse-head" });
    const refEl = head.createSpan({ cls: "pi-verse-ref", text: g.label });
    // "Open in…" button: straight there when one target is on, a menu when several.
    const targets = OPEN_IN.filter((t) => this.plugin.settings.openIn?.[t.id]);
    if (targets.length && g.ref && g.ref.book <= 66) {
      const btn = refEl.createSpan({ cls: "pi-verse-openin",
        attr: { "aria-label": targets.length === 1 ? `Open in ${targets[0].name}` : "Open in…" } });
      setIcon(btn, "external-link");
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        const menu = new Menu();
        addOpenIn(menu, this.plugin, g.ref);
        if (targets.length === 1) { this.hideVerse(); window.open(targets[0].url(g.ref, (this.plugin.settings.openInVersion?.[targets[0].id] || "").trim())); return; }
        this.verseMenuOpen = true;
        menu.onHide(() => { this.verseMenuOpen = false; this.scheduleHideVerse(); });
        menu.showAtMouseEvent(evt);
      });
    }
    // Tabs for the downloaded translations: one click switches.
    this.verseTabs(head.createDiv({ cls: "pi-verse-trs" }), label, g, id);
    const body = pop.createDiv({ cls: "pi-verse-body pi-verse-note", text: "Loading…" });
    this.placeVerse(pop, label);

    if (!VALID_ID.test(id || "")) {
      body.setText("Choose a translation in Passage Index settings.");
      this.placeVerse(pop, label);
      return;
    }
    const bible = await this.plugin.loadBible(id);
    if (this.versePop?.el !== pop) return; // closed or replaced while loading
    body.empty();
    if (!bible) {
      // Not downloaded yet: offer to download it here (the only network use, on request).
      body.setText(`The ${info.short} isn't downloaded yet.`);
      const btn = body.createEl("button", { cls: "pi-verse-download", text: `Download the ${info.short}` });
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.setText("Downloading…");
        const ok = await this.plugin.downloadBible(id);
        if (this.versePop?.el !== pop) return;
        if (ok) this.showVerse(label, g, id, true);
        else { btn.disabled = false; btn.setText("Try again"); }
      });
      this.placeVerse(pop, label);
      return;
    }
    const t = passageText(bible, g.ref);
    if (!t.ok) {
      body.setText(t.note);
      if (t.missingBook && t.code) await this.missingBookHint(body, pop, label, g, id, t.code);
      this.placeVerse(pop, label);
      return;
    }
    body.removeClass("pi-verse-note");

    // Poetry (any verse with line breaks) gets one block per verse; prose flows as a paragraph.
    const poetry = t.verses.some((x) => x.text && x.text.includes("\n"));
    const text = body.createDiv({ cls: "pi-verse-text" + (poetry ? " is-poetry" : "") });
    const multiChapter = t.verses.some((x) => x.c !== t.verses[0].c);
    t.verses.forEach((x, i) => {
      const v = text.createSpan({ cls: "pi-verse" });
      const newChapter = multiChapter && (i === 0 || x.c !== t.verses[i - 1].c);
      v.createEl("sup", { cls: "pi-verse-num", text: newChapter ? `${x.c}:${x.v}` : String(x.v) });
      if (x.text === null) { v.createSpan({ cls: "pi-verse-missing", text: `(not in the ${bible.short || bible.id})` }); }
      else {
        x.text.split("\n").forEach((line, j) => {
          if (j) v.createEl("br");
          const indent = line.match(/^\t*/)[0].length;
          v.appendText(" ".repeat(indent) + line.slice(indent));
        });
      }
      if (!poetry) text.appendText(" ");
    });
    if (t.more) body.createDiv({ cls: "pi-verse-more", text: `… ${t.more} more verse${t.more > 1 ? "s" : ""}` });
    this.placeVerse(pop, label);
  }

  // The pop-up's translation lacks the book: point to a downloaded one that has it (switching
  // shows it in this pop-up only; the default stays), or else offer one to download.
  async missingBookHint(body, pop, label, g, id, code) {
    const have = await this.plugin.translationsWith(code, id);
    if (this.versePop?.el !== pop) return;
    const hint = body.createDiv({ cls: "pi-verse-hint" });
    if (have.length) {
      hint.appendText(have.length === 1 ? "It's in the " : "It's in: ");
      have.forEach((other, i) => {
        if (i) hint.appendText(", ");
        const a = hint.createEl("a", { text: translationInfo(other).short, href: "#",
          attr: { "aria-label": `Show it in the ${translationInfo(other).name}` } });
        a.addEventListener("click", (evt) => { evt.preventDefault(); evt.stopPropagation(); this.showVerse(label, g, other, true); });
      });
      hint.appendText(".");
      return;
    }
    const sug = suggestTranslation(code);
    if (!sug || sug === id) { hint.remove(); return; }
    const info = translationInfo(sug);
    hint.appendText(`The ${info.short} (${info.name}) has it.`);
    const btn = hint.createEl("button", { cls: "pi-verse-download", text: `Download the ${info.short}` });
    btn.addEventListener("click", async (evt) => {
      evt.stopPropagation();
      btn.disabled = true;
      btn.setText("Downloading…");
      const ok = await this.plugin.downloadBible(sug);
      if (this.versePop?.el !== pop) return;
      if (ok) this.showVerse(label, g, sug, true);
      else { btn.disabled = false; btn.setText("Try again"); }
    });
  }

  // Beside the pane (to its left in the right sidebar), level with the label, kept on screen.
  // In the pane: beside the pane (left of it, else right). Elsewhere (the Connections tab,
  // perhaps in its own window): beside the label itself (right of it, else left), since the
  // pane's position means nothing there (bug 26). Always kept inside the label's window.
  placeVerse(pop, label) {
    const win = label.ownerDocument.defaultView || window;
    const at = label.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight, gap = 8;
    let left;
    if (this.containerEl.contains(label)) {
      const pane = this.containerEl.getBoundingClientRect();
      left = pane.left - w - gap;
      if (left < gap) left = pane.right + gap;
    } else {
      left = at.right + gap;
      if (left + w > win.innerWidth - gap) left = at.left - w - gap;
    }
    left = Math.max(gap, Math.min(left, win.innerWidth - w - gap));
    const top = Math.max(gap, Math.min(at.top - gap, win.innerHeight - h - gap));
    pop.setCssProps({ "--pi-pop-left": `${left}px`, "--pi-pop-top": `${top}px` });
  }

  // Translation tabs in the pop-up header: one per downloaded translation (catalog order,
  // so each keeps its place), the current one highlighted. One click switches, and the one
  // picked becomes the default. Past MAX tabs, the rest go behind "…". "+" opens settings.
  async verseTabs(el, label, g, current) {
    const MAX = 6;
    const ids = await this.plugin.downloadedBibles();
    if (current && !ids.includes(current)) ids.unshift(current); // chosen but not downloaded yet
    let shown = ids.slice(0, MAX);
    if (!shown.includes(current)) shown = [...shown.slice(0, MAX - 1), current];
    const rest = ids.filter((x) => !shown.includes(x));
    const pick = async (id) => {
      if (id === current) return;
      this.plugin.settings.bibleTranslation = id;
      await this.plugin.saveSettings();
      this.showVerse(label, g, id, true);
    };
    for (const id of shown) {
      const t = translationInfo(id);
      const tab = el.createSpan({ cls: "pi-verse-tr" + (id === current ? " is-active" : ""), text: t.short,
        attr: { "aria-label": t.name + (id === current ? "" : ". Click to switch.") } });
      tab.addEventListener("click", (evt) => { evt.stopPropagation(); pick(id); });
    }
    if (rest.length) {
      const more = el.createSpan({ cls: "pi-verse-tr", text: "…", attr: { "aria-label": `${rest.length} more` } });
      more.addEventListener("click", (evt) => {
        evt.stopPropagation();
        const menu = new Menu();
        for (const id of rest) {
          const t = translationInfo(id);
          menu.addItem((i) => i.setTitle(`${t.short} — ${t.name}`).onClick(() => pick(id)));
        }
        this.verseMenuOpen = true;
        menu.onHide(() => { this.verseMenuOpen = false; this.scheduleHideVerse(); });
        menu.showAtMouseEvent(evt);
      });
    }
    const add = el.createSpan({ cls: "pi-verse-tr pi-verse-add", attr: { "aria-label": "Download more translations" } });
    setIcon(add, "plus");
    add.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.hideVerse();
      this.plugin.openSettings("verse");
    });
  }

  scheduleHideVerse() {
    window.clearTimeout(this.verseTimer);
    this.verseTimer = window.setTimeout(() => {
      const p = this.versePop;
      if (p && !p.sticky && !this.verseMenuOpen && !p.el.matches(":hover") && !p.label.matches(":hover")) this.hideVerse();
    }, 250);
  }

  hideVerse() {
    window.clearTimeout(this.verseTimer);
    const extra = this.versePop?.win, h = this.winHandlers;
    if (extra && h) {
      extra.removeEventListener("keydown", h.keydown);
      extra.removeEventListener("keyup", h.keyup);
      extra.document.removeEventListener("mousedown", h.mousedown);
    }
    this.versePop?.el.ownerDocument.body.removeClass("pi-verse-open");
    this.versePop?.el.remove();
    this.versePop = null;
  }

  // The line where the reference sits, centred on the reference (it may be far into a long line).
  previewLine(item, n) {
    if (!n.lineText) { item.createDiv({ cls: "pi-line pi-faint", text: "In the note's title" }); return; }
    const line = item.createDiv({ cls: "pi-line" });
    const i = n.lineCol >= 0 && n.lineText.startsWith(n.refText, n.lineCol) ? n.lineCol : n.lineText.indexOf(n.refText);
    const p = plainAround(n.lineText, i, n.refText.length);
    if (p.ref) {
      line.appendText(clip(p.before, 60, true));
      line.createEl("mark", { text: p.ref });
      line.appendText(clip(p.after, 80, false));
    } else line.appendText(clip(p.before, 140, false));
    if (n.more) line.createSpan({ cls: "pi-more", text: ` (+${n.more} more)` });
  }

  // Click opens at the line; right-click menu; hover preview scrolled to the line.
  wireItem(item, n, file, extra) {
    item.addEventListener("click", () => this.plugin.openResult(n.path, n.line, n.col, n.refText));
    item.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      this.itemMenu(evt, n, file, extra);
    });
    item.addEventListener("mouseover", (event) => {
      this.app.workspace.trigger("hover-link", {
        event, source: VIEW_TYPE, hoverParent: this, targetEl: item,
        linktext: n.path, sourcePath: file?.path || "",
        state: n.line >= 0 ? { scroll: n.line } : undefined,
      });
    });
  }

  // Topics: every topic note reached through any passage this note cites, listed once.
  // Not-yet-linked topics come first; ones the note already links to are tagged "linked".
  // Hidden when there are none.
  renderTopics(el, file, isHidden, groups) {
    const all = this.plugin.index.topicsFor(file.path, (p) => this.plugin.isTopic(p), groups);
    if (!all.length) return;
    const linkedSet = this.plugin.linkedPaths(file);
    const topics = [];
    let nHidden = 0;
    for (const t of all) {
      const via = t.via.filter((v) => !isHidden(v));
      if (!via.length) { nHidden++; continue; }
      topics.push({ ...t, via, linked: linkedSet.has(t.path) });
    }
    sortTopics(topics);

    const det = el.createEl("details", { cls: "pi-group pi-topics" + (topics.length ? "" : " is-empty") });
    const remembered = this.openState.get(file.path) || {};
    det.open = remembered["__topics"] ?? false;
    det.addEventListener("toggle", () => {
      const st = this.openState.get(file.path) || {};
      st["__topics"] = det.open;
      this.openState.set(file.path, st);
    });
    const sum = det.createEl("summary");
    setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
    sum.createSpan({ cls: "pi-passage", text: "Topics" });
    sum.createSpan({ cls: "pi-count", text: String(topics.length),
      attr: nHidden ? { "aria-label": `${nHidden} hidden` } : {} });
    const list = det.createDiv({ cls: "pi-list" });

    for (const t of topics) {
      const best = t.via[0];
      const n = { ...best, path: t.path };
      const item = list.createDiv({ cls: "pi-item pi-topic-row" + (t.linked ? " is-linked" : "") });
      const top = item.createDiv({ cls: "pi-item-top" });
      top.createSpan({ cls: "pi-name", text: t.path.split("/").pop().replace(/\.md$/, "") });
      const meta = top.createSpan({ cls: "pi-meta" });
      if (t.linked) meta.createSpan({ cls: "pi-tag pi-linked", text: "linked", attr: { "aria-label": "This note already links to it" } });
      const via = item.createDiv({ cls: "pi-via" });
      via.appendText("via ");
      t.via.forEach((v, i) => {
        if (i) via.appendText(" · ");
        via.createSpan({ cls: "pi-via-ref" + (v.isMain ? " is-main" : ""), text: v.passage,
          attr: { "aria-label": v.matchTip || `${v.matchLabel}: ${v.refText}` } });
      });
      this.previewLine(item, n);
      this.wireItem(item, n, file);
    }
    if (!topics.length) list.createDiv({ cls: "pi-none", text: "No topics." });
    if (nHidden) {
      const more = list.createDiv({ cls: "pi-none pi-broad",
        text: `${nHidden} topic${nHidden > 1 ? "s" : ""} reached only by chapter mentions or broad matches hidden — show` });
      more.addEventListener("click", () => { this.hideBroad = false; this.render(); });
    }
  }

  // Rabbit trails: saved lines whose passage this note touches, or that were saved from it.
  // Open by default (it's a reminder). Each row: the passage, then the rest of the line (the
  // reason and where it came from). Click opens the rabbit-trails note at the line.
  // Hidden when there are none.
  renderRabbitTrails(el, file) {
    const items = this.plugin.rabbitTrailsFor(file);
    if (!items.length) return;
    const det = el.createEl("details", { cls: "pi-group pi-rabbit" });
    const remembered = this.openState.get(file.path) || {};
    det.open = remembered["__rabbit"] ?? true;
    det.addEventListener("toggle", () => {
      const st = this.openState.get(file.path) || {};
      st["__rabbit"] = det.open;
      this.openState.set(file.path, st);
    });
    const sum = det.createEl("summary");
    setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
    sum.createSpan({ cls: "pi-passage", text: "Rabbit trails" });
    sum.createSpan({ cls: "pi-count", text: String(items.length) });
    const list = det.createDiv({ cls: "pi-list" });
    const from = this.plugin.rabbitFrom();
    for (const it of items) this.renderRabbitRow(list, it, file, { from: from.get(it.line) });
  }

  // The Rabbit trails tab: every saved line, newest first or in Bible order (with book
  // headings). Lines that touch the note you're reading, or were saved from it, are tagged.
  renderRabbitTab(el, file) {
    const s = this.plugin.settings;
    const path = this.plugin.rabbitPath();
    const all = this.plugin.index.parkedAll(path);
    const wrap = el.createDiv({ cls: "pi-rabbit-tab" });
    if (!all.length) {
      const msg = wrap.createDiv({ cls: "pi-empty" });
      msg.appendText("No rabbit trails yet. In the Index tab, right-click a passage and choose “Save as a rabbit trail…” to keep it for later. ");
      msg.appendText(`They're kept in ${path}.`);
      return;
    }
    const from = this.plugin.rabbitFrom();
    const here = new Set(this.plugin.rabbitTrailsFor(file).map((x) => x.line));
    const bar = wrap.createDiv({ cls: "pi-rabbit-bar" });
    bar.createSpan({ cls: "pi-rabbit-total", text: `${all.length} saved` });
    const order = s.rabbitOrder === "bible" ? "bible" : "newest";
    for (const [id, text] of [["newest", "Newest first"], ["bible", "Bible order"]]) {
      const b = bar.createSpan({ cls: "pi-rabbit-order" + (order === id ? " is-active" : ""), text });
      b.addEventListener("click", async () => {
        if (order === id) return;
        s.rabbitOrder = id;
        await this.plugin.saveSettings();
        this.render();
      });
    }
    const open = bar.createSpan({ cls: "pi-rabbit-open clickable-icon", attr: { "aria-label": `Open ${path}` } });
    setIcon(open, "file-text");
    open.addEventListener("click", () => this.plugin.openResult(path, -1));

    const items = order === "bible"
      ? [...all].sort((a, b) => (a.ref.book - b.ref.book) || (lo(a.ref) - lo(b.ref)) || (hi(a.ref) - hi(b.ref)) || (a.line - b.line))
      : [...all].reverse(); // new lines go at the end of the note
    const list = wrap.createDiv({ cls: "pi-list" });
    let book = null;
    for (const it of items) {
      if (order === "bible" && it.ref.book !== book) {
        book = it.ref.book;
        list.createDiv({ cls: "pi-map-label pi-rabbit-book", text: it.ref.bookName || BOOK_NAME[book] || "" });
      }
      const f = from.get(it.line);
      this.renderRabbitRow(list, { ...it, fromHere: f === file }, file, { from: f, here: here.has(it.line) });
    }
  }

  // The Gaps tab: passages your notes cite (verse references) that no note is about, most
  // cited first or in Bible order, for the whole vault or one book. Each row opens to the
  // notes that cite it, with "Start a note"; right-click for more. The list follows the index,
  // so a row goes away once a note on it exists.
  // Gaps counts a verse as written only when some note's main passage covers it. In a vault
  // where few notes have one (names without passages, no passage property), nearly every verse
  // looks like a gap; say why, once at the top.
  renderMainPassageHint(wrap, rabbit) {
    let cite = 0, withMain = 0;
    for (const [path, e] of this.plugin.index.files) {
      if (path === rabbit || this.plugin.isTopic(path) || this.plugin.isHub(path)) continue;
      if (!e.refs.some((r) => r.line >= 0 && r.v1 != null)) continue;
      cite++;
      if (e.main.length) withMain++;
    }
    if (cite < 5 || withMain / cite >= 0.25) return;
    const hint = wrap.createDiv({ cls: "pi-none pi-main-hint" });
    hint.appendText(`Only ${withMain} of the ${plural(cite, "note")} that cite verses ${withMain === 1 ? "has" : "have"} a main passage, so most verses show as gaps here. `);
    hint.appendText("A verse counts as written when a note is about it: name the note after its passage (Revelation 3v1-6), or use “Set main passage…” at the top of the pane. ");
    hint.appendText("If your notes already have a property for this (ref, scripture…), add its name in Settings → Passage Index → Index → Main passage property.");
  }

  renderGapsTab(el, file) {
    const s = this.plugin.settings;
    const rabbit = this.plugin.rabbitPath();
    const all = this.plugin.index.unwritten(rabbit);
    const wrap = el.createDiv({ cls: "pi-gaps-tab" });
    if (!all.length) { wrap.createDiv({ cls: "pi-empty", text: "Every verse your notes cite has a note of its own." }); return; }
    this.renderMainPassageHint(wrap, rabbit);

    const perBook = new Map();
    for (const g of all) perBook.set(g.ref.book, (perBook.get(g.ref.book) || 0) + 1);
    if (this.gapsBook && !perBook.has(this.gapsBook)) this.gapsBook = 0;
    const rows = this.gapsBook ? all.filter((g) => g.ref.book === this.gapsBook) : all;

    const bar = wrap.createDiv({ cls: "pi-rabbit-bar" });
    const pick = bar.createEl("select", { cls: "dropdown pi-gaps-book" });
    pick.createEl("option", { value: "0", text: `All books (${all.length})` });
    for (const b of [...perBook.keys()].sort((a, b) => a - b)) {
      pick.createEl("option", { value: String(b), text: `${BOOK_NAME[b] || mapAbbr(b)} (${perBook.get(b)})` });
    }
    pick.value = String(this.gapsBook || 0);
    pick.addEventListener("change", () => { this.gapsBook = Number(pick.value); this.render(); });
    bar.createSpan({ cls: "pi-rabbit-total" });
    const order = s.gapsOrder === "bible" ? "bible" : "cited";
    for (const [id, text] of [["cited", "Most cited"], ["bible", "Bible order"]]) {
      const b = bar.createSpan({ cls: "pi-rabbit-order" + (order === id ? " is-active" : ""), text });
      b.addEventListener("click", async () => {
        if (order === id) return;
        s.gapsOrder = id;
        await this.plugin.saveSettings();
        this.render();
      });
    }
    wrap.createDiv({ cls: "pi-map-sum", text: `${plural(rows.length, "passage")} your notes cite with no note of their own` });

    // Passages already saved as a rabbit trail are tagged.
    const parked = this.plugin.index.parkedAll(rabbit);
    const isParked = (ref) => parked.some((p) => p.ref.book === ref.book && lo(p.ref) <= hi(ref) && lo(ref) <= hi(p.ref));
    const sorted = order === "bible"
      ? [...rows].sort((a, b) => (a.ref.book - b.ref.book) || (lo(a.ref) - lo(b.ref)) || (hi(a.ref) - hi(b.ref)))
      : rows;
    if (!this.gapsOpen) this.gapsOpen = new Set();
    const view = `${this.gapsBook || 0}|${order}`; // a new book or order starts at the first page
    if (this.gapsView !== view) { this.gapsView = view; this.gapsShown = GAPS_PAGE; }
    const shown = sorted.slice(0, Math.max(this.gapsShown || 0, GAPS_PAGE));
    const list = wrap.createDiv({ cls: "pi-gaps" });
    let book = null;
    for (const g of shown) {
      if (order === "bible" && !this.gapsBook && g.ref.book !== book) {
        book = g.ref.book;
        list.createDiv({ cls: "pi-map-label pi-rabbit-book", text: BOOK_NAME[book] || g.ref.bookName || "" });
      }
      const det = list.createEl("details", { cls: "pi-group pi-gap" });
      det.open = this.gapsOpen.has(g.key);
      det.addEventListener("toggle", () => { if (det.open) this.gapsOpen.add(g.key); else this.gapsOpen.delete(g.key); });
      const sum = det.createEl("summary");
      setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
      const label = sum.createSpan({ cls: "pi-passage", text: g.passage });
      this.wireVerse(label, { label: g.passage, ref: g.ref });
      if (isParked(g.ref)) sum.createSpan({ cls: "pi-tag pi-from-here", text: "rabbit trail", attr: { "aria-label": "Saved as a rabbit trail" } });
      sum.createSpan({ cls: "pi-count", text: String(g.notes.length), attr: { "aria-label": `Cited in ${plural(g.notes.length, "note")}` } });
      sum.addEventListener("contextmenu", (evt) => {
        evt.preventDefault();
        const menu = new Menu();
        menu.addItem((i) => i.setTitle(`Start a note on ${g.passage}…`).setIcon("file-plus").onClick(() => this.plugin.startNote(g.ref, file)));
        menu.addItem((i) => i.setTitle("Save as a rabbit trail…").setIcon("bookmark-plus").onClick(() => this.plugin.saveRabbitTrail(g.ref, file)));
        if (g.ref.book <= 66) menu.addItem((i) => i.setTitle("Show in Map").setIcon("map").onClick(() => this.showInMap(g.ref)));
        menu.addSeparator();
        menu.addItem((i) => i.setTitle("Copy reference").setIcon("copy").onClick(() => this.copy(g.passage, "Reference copied")));
        menu.showAtMouseEvent(evt);
      });
      // The citing notes are drawn when the row is first opened (large vaults: thousands of rows).
      let filled = false;
      const fill = () => {
        if (filled) return;
        filled = true;
        const inner = det.createDiv({ cls: "pi-list" });
        for (const n of g.notes) mapNoteItem(inner, this.plugin, { file, hoverParent: this }, n, n.count > 1 ? `×${n.count}` : null);
        const none = inner.createDiv({ cls: "pi-none" });
        const start = none.createEl("a", { cls: "pi-start-note", text: "Start a note", href: "#", attr: { "aria-label": `Start a note on ${g.passage}` } });
        start.addEventListener("click", (evt) => { evt.preventDefault(); this.plugin.startNote(g.ref, file); });
      };
      if (det.open) fill();
      det.addEventListener("toggle", () => { if (det.open) fill(); });
    }
    // Rows are drawn GAPS_PAGE at a time; "Show more" adds the next page.
    const left = sorted.length - shown.length;
    if (left > 0) {
      const more = wrap.createDiv({ cls: "pi-none" }).createEl("a", { cls: "pi-start-note", href: "#",
        text: `Show ${Math.min(left, GAPS_PAGE)} more (${left} not shown)` });
      more.addEventListener("click", (evt) => { evt.preventDefault(); this.gapsShown = shown.length + GAPS_PAGE; this.render(); });
    }
  }

  // One saved line: the passage, then the rest of the line (why, and where it came from).
  // Click opens the rabbit-trails note at the line; right-click for more.
  // opts: from (the note it was saved from, or undefined), here (touches the note being read).
  renderRabbitRow(list, it, file, { from, here } = {}) {
    const item = list.createDiv({ cls: "pi-item pi-rabbit-row" });
    const top = item.createDiv({ cls: "pi-item-top" });
    top.createSpan({ cls: "pi-name", text: it.passage });
    const meta = top.createSpan({ cls: "pi-meta" });
    if (it.fromHere) meta.createSpan({ cls: "pi-tag pi-from-here", text: "from here", attr: { "aria-label": "Saved while reading this note" } });
    else if (here) meta.createSpan({ cls: "pi-tag pi-from-here", text: "this note", attr: { "aria-label": "The note you're reading cites this passage" } });
    // The rest of the line: "— why (from [[Note]], date)", as plain text.
    const at = it.lineCol >= 0 && it.lineText.startsWith(it.refText, it.lineCol) ? it.lineCol : it.lineText.indexOf(it.refText);
    const rest = plainMarkdown(at >= 0 ? it.lineText.slice(at + it.refText.length) : it.lineText).replace(/^[\s—–:-]+/, "");
    if (rest) item.createDiv({ cls: "pi-line", text: clip(rest, 160, false) });
    item.addEventListener("click", () => this.plugin.openResult(it.path, it.line, it.col, it.refText));
    item.addEventListener("mouseover", (event) => this.app.workspace.trigger("hover-link", {
      event, source: VIEW_TYPE, hoverParent: this, targetEl: item, linktext: it.path, sourcePath: file?.path || "",
      state: { scroll: it.line } }));
    item.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      const menu = new Menu();
      menu.addItem((i) => i.setTitle("Open at this line").setIcon("file-text")
        .onClick(() => this.plugin.openResult(it.path, it.line, it.col, it.refText)));
      if (from && from !== file) menu.addItem((i) => i.setTitle(`Open “${from.basename}” (where it came from)`).setIcon("undo-2")
        .onClick(() => this.plugin.openResult(from.path, -1)));
      if (it.ref) menu.addItem((i) => i.setTitle(`Start a note on ${it.passage}…`).setIcon("file-plus")
        .onClick(() => this.plugin.startNote(it.ref, from || file)));
      if (it.ref?.book <= 66) menu.addItem((i) => i.setTitle("Show in Map").setIcon("map").onClick(() => this.showInMap(it.ref)));
      menu.addItem((i) => i.setTitle("Copy this line").setIcon("copy").onClick(() => this.copy(it.lineText, "Line copied")));
      menu.addSeparator();
      menu.addItem((i) => i.setTitle("Remove (done with it)…").setIcon("trash-2").onClick(() => this.plugin.removeRabbitTrail(it)));
      menu.showAtMouseEvent(evt);
    });
  }

  // Intertext Register: This passage uses / Used by / Open questions, above the passage groups.
  // With none yet, a note with a main passage gets a folded section with a hint and Add intertext…;
  // other notes show nothing. Verses the note cites that aren't intertexts yet are offered at
  // the end ("Cited here"); with none yet and some to offer, the section starts open.
  renderIntertexts(el, file) {
    const its = this.plugin.index.intertextsFor(file.path);
    const { uses, usedBy, open } = its;
    const cands = this.plugin.index.intertextCandidates(file.path, its);
    const main = this.plugin.index.files.get(file.path)?.main || [];
    const none = !uses.length && !usedBy.length && !open.length;
    if (none && !main.length) return;
    const here = main.length ? main.map(format).join("; ") : "This note";
    const det = el.createEl("details", { cls: "pi-group pi-intertexts" + (none ? " pi-it-none" : "") });
    const remembered = this.openState.get(file.path) || {};
    det.open = remembered["__intertexts"] ?? (none && cands.length > 0);
    det.addEventListener("toggle", () => {
      const st = this.openState.get(file.path) || {};
      st["__intertexts"] = det.open;
      this.openState.set(file.path, st);
    });
    const sum = det.createEl("summary");
    setIcon(sum.createSpan({ cls: "pi-chevron" }), "chevron-right");
    sum.createSpan({ cls: "pi-passage", text: "Intertexts" });
    if (none) sum.createSpan({ cls: "pi-folder", text: cands.length ? `none yet · ${cands.length} cited here` : "none yet" });
    else sum.createSpan({ cls: "pi-count", text: String(uses.length + usedBy.length + open.length) });
    sum.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      const menu = new Menu();
      menu.addItem((i) => i.setTitle("Add intertext…").setIcon("arrow-right-left").onClick(() => this.plugin.addIntertext(file)));
      menu.showAtMouseEvent(evt);
    });
    const list = det.createDiv({ cls: "pi-list" });
    const addLink = (text) => {
      const a = list.createDiv({ cls: "pi-none pi-it-add" }).createEl("a", { cls: "pi-start-note", text, href: "#" });
      a.addEventListener("click", (evt) => { evt.preventDefault(); this.plugin.addIntertext(file); });
    };
    // Cited here, not yet an intertext: one link per verse; a click opens Add intertext… with it.
    const CANDS_SHOWN = 8;
    const offer = () => {
      if (!cands.length) return;
      list.createDiv({ cls: "pi-it-head", text: "Cited here, not yet intertexts",
        attr: { "aria-label": `Verses this note cites outside ${here}'s book. Click one to record how ${here} relates to it.` } });
      const box = list.createDiv({ cls: "pi-it-cands" });
      const draw = (all) => {
        box.empty();
        for (const c of all ? cands : cands.slice(0, CANDS_SHOWN)) {
          const a = box.createEl("a", { cls: "pi-it-cand", href: "#", text: c.passage + (c.count > 1 ? ` ×${c.count}` : ""),
            attr: { "aria-label": `Add ${c.passage} as an intertext…` + (c.count > 1 ? ` (cited ${c.count} times here)` : "") } });
          a.addEventListener("click", (evt) => { evt.preventDefault(); this.plugin.addIntertext(file, c.ref); });
        }
        if (!all && cands.length > CANDS_SHOWN) {
          const more = box.createEl("a", { cls: "pi-it-cand pi-it-more", href: "#", text: `+${cands.length - CANDS_SHOWN} more` });
          more.addEventListener("click", (evt) => { evt.preventDefault(); draw(true); });
        }
      };
      draw(false);
    };
    if (none) {
      list.createDiv({ cls: "pi-none", text: cands.length
        ? `No intertexts yet. Does ${here} quote, allude to or echo any of these? Click one to record it.`
        : `No intertexts yet. Record a text that ${here} quotes, alludes to or echoes, or one that uses it. You can also right-click a reference in the note, or a passage below.` });
      offer();
      addLink("Add intertext…");
      return;
    }

    // Uses rows go to the target passage's note (n.home); other rows go to the line in the other note.
    const row = (n, fill) => {
      const item = list.createDiv({ cls: "pi-item pi-it-row" });
      fill(item);
      const go = n.home ? { ...n, path: n.home, line: -1 } : n;
      // The link as a sentence ("Acts 13:33 quotes Psalms 2:7–9"), so the direction is never in doubt.
      const verb = n.relation === "unspecified" ? "is connected to" : n.relation;
      const said = n.side === "uses" ? `${here} ${verb} ${n.passage}. ` : n.side === "usedBy" ? `${n.passage} ${verb} ${here}. ` : "";
      const tip = said + (n.home === null ? "No note for this passage yet; opens the line in this note." : "");
      if (tip) item.setAttr("aria-label", tip.trim());
      item.addEventListener("click", () => this.plugin.openResult(go.path, go.line, go.col, go.refText));
      // Uses / Used by rows can be removed (the line, wherever it is); open questions are tasks.
      const remove = n.side && n.target ? (menu) => menu.addItem((i) => i.setTitle("Remove this intertext…").setIcon("trash-2")
        .onClick(() => this.plugin.removeIntertext(n))) : null;
      item.addEventListener("contextmenu", (evt) => { evt.preventDefault(); this.itemMenu(evt, go, file, remove); });
      item.addEventListener("mouseover", (event) => {
        this.app.workspace.trigger("hover-link", {
          event, source: VIEW_TYPE, hoverParent: this, targetEl: item,
          linktext: go.path, sourcePath: file.path, state: go.line >= 0 ? { scroll: go.line } : undefined,
        });
      });
    };
    // Under "This passage uses" the tag reads passive ("2 Samuel 7:14 · alluded to"); under "Used by"
    // active ("Acts 13:33 · quotes"), so each row reads the right way round.
    const PASSIVE = { quotes: "quoted", "alludes to": "alluded to", echoes: "echoed" };
    const relTag = (parent, rel, passive) => parent.createSpan({ cls: `pi-tag pi-rel pi-rel-${rel.replace(/\s+/g, "-")}`,
      text: rel === "unspecified" ? "kind not said" : passive ? PASSIVE[rel] : rel });
    const extra = (item, n) => {
      const bits = [n.description, n.citation && `(${n.citation})`].filter(Boolean).join(" ");
      if (bits) item.createDiv({ cls: "pi-line", text: clip(bits, 140, false) });
    };

    if (uses.length) {
      list.createDiv({ cls: "pi-it-head", text: main.length ? "This passage uses" : "This note uses" });
      for (const n of uses) row({ ...n, side: "uses" }, (item) => {
        const top = item.createDiv({ cls: "pi-item-top" });
        top.createSpan({ cls: "pi-name", text: n.passage });
        relTag(top.createSpan({ cls: "pi-meta" }), n.relation, true);
        extra(item, n);
      });
    }
    if (usedBy.length) {
      list.createDiv({ cls: "pi-it-head", text: "Used by" });
      for (const n of usedBy) row({ ...n, side: "usedBy" }, (item) => {
        const top = item.createDiv({ cls: "pi-item-top" });
        top.createSpan({ cls: "pi-name", text: n.passage });
        const meta = top.createSpan({ cls: "pi-meta" });
        relTag(meta, n.relation);
        // Reverse lines from this note have no other note to name.
        if (n.noteName && n.noteName !== n.passage && n.noteName.replace(/(\d)v(\d)/g, "$1:$2") !== n.passage) meta.createSpan({ cls: "pi-folder", text: n.noteName });
        extra(item, n);
      });
    }
    if (open.length) {
      list.createDiv({ cls: "pi-it-head", text: "Open questions" });
      for (const n of open) row(n, (item) => {
        item.addClass("pi-open");
        const text = plainMarkdown(n.lineText.replace(/\s*#intertext\b/gi, ""));
        const line = item.createDiv({ cls: "pi-it-task" });
        // Questions read from the start; the matching reference is highlighted if it fits.
        const shown = clip(text, 180, false);
        const i = shown.indexOf(n.refText);
        if (i >= 0) {
          line.appendText("○ " + shown.slice(0, i));
          line.createEl("mark", { text: n.refText });
          line.appendText(shown.slice(i + n.refText.length));
        } else line.appendText("○ " + shown);
        item.createDiv({ cls: "pi-folder", text: n.noteName });
      });
    }
    offer();
    addLink("Add intertext…");
  }

  // Right-click on a passage heading.
  groupMenu(evt, g, det, setAll, file, gDim, emptyRefs) {
    const menu = new Menu();
    const name = (p) => p.split("/").pop().replace(/\.md$/, "");
    const tfile = (p) => this.app.vault.getAbstractFileByPath(p);

    // The note being read: its own passage(s). It doesn't list itself, so check it here.
    const mains = this.plugin.index.files.get(file.path)?.main || [];
    // Notes whose own main passage is exactly this one (e.g. the verse note or a question note).
    const homes = g.notes.filter((n) => n.about && n.match === "exact").slice(0, 5);
    // No "Start a note" when the note you're reading already covers this passage.
    const coveredHere = mains.some((m) => covers(m, g.ref));
    for (const n of homes) {
      menu.addItem((i) => i.setTitle(`Open “${name(n.path)}”`).setIcon("file-text")
        .onClick(() => this.plugin.openResult(n.path, -1)));
    }
    if (!homes.length && !coveredHere) menu.addItem((i) => i.setTitle(`Start a note on ${g.label}…`).setIcon("file-plus").onClick(() => this.plugin.startNote(g.ref, file)));
    menu.addItem((i) => i.setTitle("Save as a rabbit trail…").setIcon("bookmark-plus").onClick(() => this.plugin.saveRabbitTrail(g.ref, file)));
    // Not for the note's own passage (a note can't be its own intertext).
    const own = mains.some((m) => covers(m, g.ref) || covers(g.ref, m));
    if (!own) menu.addItem((i) => i.setTitle(`Add ${g.label} as an intertext…`).setIcon("arrow-right-left").onClick(() => this.plugin.addIntertext(file, g.ref)));
    menu.addSeparator();
    if (addOpenIn(menu, this.plugin, g.ref)) menu.addSeparator();

    if (this.plugin.index.placesIn(file.path, g.ref).length) {
      menu.addItem((i) => i.setTitle("Show in this note").setIcon("locate").onClick(() => this.plugin.showInNote(file, g)));
    }
    if (g.ref?.book <= 66) menu.addItem((i) => i.setTitle("Show in Map").setIcon("map").onClick(() => this.showInMap(g.ref)));
    if (!g.isMain) {
      menu.addSeparator();
      this.passageDimItems(menu, g, file, gDim, emptyRefs);
      menu.addSeparator();
    }
    menu.addItem((i) => i.setTitle(`Copy “${g.label}”`).setIcon("copy")
      .onClick(() => this.copy(g.label, "Passage copied")));
    if (g.notes.length) {
      menu.addItem((i) => i.setTitle(g.notes.length === 1 ? "Copy link to this note" : `Copy links to these ${g.notes.length} notes`).setIcon("links-coming-in")
        .onClick(() => {
          const links = g.notes.map((n) => tfile(n.path)).filter(Boolean)
            .map((f) => "- " + this.app.fileManager.generateMarkdownLink(f, file.path));
          this.copy(links.join("\n"), `${links.length} links copied`);
        }));
    }
    if (g.notes.length && g.notes.length <= 10) {
      menu.addItem((i) => i.setTitle(`Open all ${g.notes.length} in new tabs`).setIcon("layers")
        .onClick(async () => { for (const n of g.notes) await this.plugin.openResult(n.path, n.line, n.col, n.refText); }));
    }
    menu.addSeparator();
    menu.addItem((i) => i.setTitle("Collapse the others").setIcon("chevrons-down-up")
      .onClick(() => { setAll(false, det); det.open = true; }));
    menu.addItem((i) => i.setTitle("Collapse all").setIcon("chevrons-down-up").onClick(() => setAll(false)));
    menu.addItem((i) => i.setTitle("Expand all").setIcon("chevrons-up-down").onClick(() => setAll(true)));
    menu.showAtMouseEvent(evt);
  }

  // Right-click on a result.
  // extra(menu): optional, adds items at the end (e.g. Remove on Intertexts rows).
  itemMenu(evt, n, file, extra) {
    const f = this.app.vault.getAbstractFileByPath(n.path);
    if (!(f instanceof TFile)) return;
    const menu = new Menu();
    menu.addItem((i) => i.setTitle("Open in new tab").setIcon("file-plus")
      .onClick(() => this.plugin.openResult(n.path, n.line, n.col, n.refText, "tab")));
    menu.addItem((i) => i.setTitle("Open to the right").setIcon("separator-vertical")
      .onClick(() => this.plugin.openResult(n.path, n.line, n.col, n.refText, "split")));
    menu.addSeparator();
    if (file && f.path !== file.path) {
      menu.addItem((i) => i.setTitle("Insert link at cursor").setIcon("link-2")
        .onClick(() => this.insertLink(f, file)));
      menu.addItem((i) => i.setTitle("Add to Related").setIcon("list-plus")
        .onClick(() => this.addToRelated(f, file)));
    }
    menu.addItem((i) => i.setTitle("Copy link").setIcon("link")
      .onClick(() => this.copy(this.app.fileManager.generateMarkdownLink(f, file?.path || ""), "Link copied")));
    if (n.lineText) {
      menu.addItem((i) => i.setTitle("Copy this line").setIcon("copy")
        .onClick(() => this.copy(n.lineText, "Line copied")));
    }
    const explorer = this.app.internalPlugins?.getPluginById?.("file-explorer");
    if (explorer?.enabled) {
      menu.addItem((i) => i.setTitle("Reveal in file explorer").setIcon("folder-open")
        .onClick(() => explorer.instance.revealInFolder(f)));
    }
    // Let other plugins (e.g. Hover Editor) add their usual file items.
    this.app.workspace.trigger("file-menu", menu, f, "passage-index", this.leaf);
    if (extra) { menu.addSeparator(); extra(menu); }
    menu.showAtMouseEvent(evt);
  }

  // Puts a link to `target` at the cursor in the note the pane is showing (`file`). The editor
  // keeps its cursor and selection while the pane has focus, so this lands where you were
  // typing. Selected text becomes the display text. Follows the vault's link settings. In
  // reading view (no cursor) the link is copied instead. Nothing is written without the click.
  insertLink(target, file) {
    const views = this.app.workspace.getLeavesOfType("markdown").map((l) => l.view)
      .filter((v) => v instanceof MarkdownView && v.file?.path === file.path);
    const recent = this.app.workspace.getMostRecentLeaf?.()?.view;
    const view = views.find((v) => v === recent && v.getMode() === "source")
      || views.find((v) => v.getMode() === "source");
    const sel = view ? view.editor.getSelection() : "";
    const alias = sel && !sel.includes("\n") ? sel : undefined;
    const link = this.app.fileManager.generateMarkdownLink(target, file.path, undefined, alias);
    if (!view) { this.copy(link, "Note is in reading view: link copied"); return; }
    view.editor.replaceSelection(link);
    this.app.workspace.setActiveLeaf(view.leaf, { focus: true });
  }

  async copy(text, msg) {
    await navigator.clipboard.writeText(text);
    new Notice(msg);
  }
}

function hiddenText(nChapter, nBroad) {
  const parts = [];
  if (nChapter) parts.push(`${nChapter} chapter mention${nChapter > 1 ? "s" : ""}`);
  if (nBroad) parts.push(`${nBroad} broad match${nBroad > 1 ? "es" : ""}`);
  return parts.join(", ") + " hidden";
}

// A note line as plain text for the pane: no list/heading/quote markers, links shown by
// their display text, no bold/italic/highlight/code marks, comments, footnotes or block ids.
// Display only; the note is untouched.
function plainMarkdown(s) {
  return s
    .replace(/%%.*?%%/g, "")
    .replace(/^\s*(>\s*)+(\[![^\]]*\][+-]?\s*)?/, "")
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[.\]\s+)?/, "")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/!?\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/!?\[\[([^\]]*)\]\]/g, (m, t) => t.replace(/#\^[\w-]+$/, "").replace(/#/g, " › "))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\^[^\]]*\]/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\*\*|__|~~|==/g, "")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1$2")
    .replace(/`+/g, "")
    .replace(/\s\^[\w-]+\s*$/, "");
}

// plainMarkdown on a line, keeping track of the reference at [i, i + len): returns the text
// before it, the reference as shown, and the text after (ref null if it can't be found).
function plainAround(text, i, len) {
  const A = String.fromCharCode(0xE000), B = String.fromCharCode(0xE001);
  if (i < 0) return { before: plainMarkdown(text), ref: null, after: "" };
  const s = plainMarkdown(text.slice(0, i) + A + text.slice(i, i + len) + B + text.slice(i + len));
  const a = s.indexOf(A), b = s.indexOf(B);
  if (a < 0 || b < a) return { before: s.split(A).join("").split(B).join(""), ref: null, after: "" };
  return { before: s.slice(0, a), ref: s.slice(a + 1, b), after: s.slice(b + 1) };
}

function clip(s, n, fromStart) {
  s = s.replace(/\s+/g, " ");
  if (s.length <= n) return s;
  return fromStart ? "…" + s.slice(s.length - n) : s.slice(0, n) + "…";
}

// "Add a Bible to your vault": a step-by-step window that writes a whole translation into the vault.
// Steps: translation → layout → options → review (download, plan, name check) → create.
class BibleWizard extends Modal {
  constructor(app, plugin, onDone) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
    const bibles = plugin.settings.bibles || [];
    this.hasMain = bibles.some((b) => b.options?.main);
    this.state = { step: 0, id: "BSB", options: { ...WIZARD_DEFAULTS, main: !this.hasMain } };
  }

  onOpen() {
    this.plugin.openWizard = this;
    this.modalEl.addClass("pi-wizard");
    this.titleEl.setText("Add a Bible to your vault");
    this.draw();
  }
  onClose() {
    this.stop = true;
    if (this.plugin.openWizard === this) this.plugin.openWizard = null;
    this.contentEl.empty();
  }

  draw() {
    const el = this.contentEl;
    el.empty();
    const steps = ["Translation", "Layout", "Options", "Review"];
    const st = this.state;
    const bar = el.createDiv({ cls: "pi-wizard-steps" });
    steps.forEach((name, i) => bar.createSpan({ cls: "pi-wizard-step" + (i === st.step ? " is-active" : i < st.step ? " is-done" : ""), text: `${i + 1}. ${name}` }));
    const body = el.createDiv({ cls: "pi-wizard-body" });
    [() => this.stepTranslation(body), () => this.stepLayout(body), () => this.stepOptions(body), () => this.stepReview(body)][st.step]();
  }

  footer(body, { back = true, next = "Next", onNext } = {}) {
    const f = new Setting(body).setClass("pi-wizard-footer");
    if (back && this.state.step > 0) f.addButton((b) => b.setButtonText("Back").onClick(() => { this.state.step--; this.draw(); }));
    if (next) f.addButton((b) => b.setButtonText(next).setCta().onClick(onNext || (() => { this.state.step++; this.draw(); })));
    return f;
  }

  example() {
    const { options: o, id } = this.state;
    const short = translationInfo(id).short;
    const root = (o.root || "Bible").replace(/^\/+|\/+$/g, "") || "Bible";
    return `${root}/${short}/${o.numbered ? "66. " : ""}Revelation/Revelation 1${o.main ? "" : ` (${short})`}.md`;
  }

  stepTranslation(body) {
    const st = this.state;
    body.createEl("p", { text: "Write a whole translation into your vault as notes: one note per chapter, each verse a small heading you can link to, like [[Revelation 1#12]]. It's optional, and Settings → Bible can remove it again." });
    const known = TRANSLATIONS.some((t) => t.id === st.id);
    new Setting(body).setName("Translation").addDropdown((d) => {
      fillTranslationSelect(d.selectEl, () => false, st.id);
      d.onChange((v) => { st.id = v === "__other" ? "" : v; this.draw(); });
    });
    if (!known) {
      new Setting(body).setName("Translation ID").setDesc("Any ID from bible.helloao.org's list of translations, e.g. eng_kjv.")
        .addText((t) => t.setPlaceholder("eng_kjv").setValue(st.id).onChange((v) => { st.id = v.trim(); }));
    }
    const info = translationInfo(st.id);
    if (st.id) {
      const d = body.createDiv({ cls: "setting-item-description pi-wizard-note" });
      d.appendText(`${info.name}. ${LICENSES[info.license]} `);
      if (info.url) d.createEl("a", { text: "Terms", href: info.url });
      d.createEl("br");
      d.appendText("Downloads about 4–9 MB from bible.helloao.org when you reach the last step.");
      const already = (this.plugin.settings.bibles || []).find((b) => b.id === st.id);
      if (already) {
        d.createEl("br");
        d.createSpan({ cls: "mod-warning", text: `Already in your vault at ${already.base}. Continuing regenerates it, replacing those notes.` });
      }
    }
    this.footer(body, { onNext: () => {
      if (!VALID_ID.test(st.id || "")) { new Notice("Choose a translation, or enter a valid id."); return; }
      // Regenerating keeps the earlier layout unless changed.
      const already = (this.plugin.settings.bibles || []).find((b) => b.id === st.id);
      if (already?.options) st.options = { ...WIZARD_DEFAULTS, ...already.options };
      st.step++;
      this.draw();
    } });
  }

  stepLayout(body) {
    const { options: o } = this.state;
    const ex = body.createDiv({ cls: "pi-wizard-example" });
    const showEx = () => ex.setText(`Example: ${this.example()}`);
    new Setting(body).setName("Folder").setDesc("Top folder for Bibles in your vault. Each translation gets its own folder inside it.")
      .addText((t) => t.setPlaceholder("Bible").setValue(o.root).onChange((v) => { o.root = v.trim() || "Bible"; showEx(); }));
    const otherMain = (this.plugin.settings.bibles || []).find((b) => b.options?.main && b.id !== this.state.id);
    new Setting(body).setName("Main translation")
      .setDesc(otherMain
        ? `Your main Bible is the ${otherMain.short}, so this one gets its name added: Revelation 1 (${translationInfo(this.state.id).short}). Remove the ${otherMain.short} first to change that.`
        : "Gets plain names (Revelation 1), so [[Revelation 1]] means this Bible. Turn off to add the translation to every name, e.g. Revelation 1 (KJV).")
      .addToggle((t) => { t.setValue(o.main && !otherMain).setDisabled(!!otherMain).onChange((v) => { o.main = v; showEx(); }); if (otherMain) o.main = false; });
    new Setting(body).setName("Number the book folders").setDesc("Adds 01.–66. to the book folders (66. Revelation) so the file explorer lists books in Bible order instead of A–Z. Links aren't affected. Leave off if you use the Local Bible Ref plugin, which expects plain folder names.")
      .addToggle((t) => t.setValue(o.numbered).onChange((v) => { o.numbered = v; showEx(); }));
    body.appendChild(ex);
    showEx();
    this.footer(body);
  }

  stepOptions(body) {
    const { options: o } = this.state;
    const toggle = (key, name, desc) => new Setting(body).setName(name).setDesc(desc).addToggle((t) => t.setValue(o[key]).onChange((v) => { o[key] = v; }));
    toggle("sections", "Section headings", "Headings like \"The Seven Golden Lampstands\", where the translation has them. If you use the Bible Linker plugin, set its verse heading level to 6 and verse offset to −1.");
    toggle("footnotes", "Translation footnotes", "Notes such as \"Or suddenly\" or \"Hebrew …\", as footnotes at the end of each chapter.");
    toggle("nav", "Previous and next links", "A line like ← Jude 1 | Revelation | Revelation 2 → above and below the text.");
    toggle("index", "Book and Bible index notes", "A note per book listing its chapters, and one note listing all the books.");
    toggle("aliases", "Short-name aliases", "\"Rev 1\" and \"Psalm 23\", so typing [[Rev 1 finds the chapter.");
    toggle("breadcrumbs", "Breadcrumbs properties", "up, previous and next in each note's properties, for the Breadcrumbs plugin.");
    this.footer(body);
  }

  async stepReview(body) {
    const st = this.state;
    const info = translationInfo(st.id);
    const status = body.createDiv({ cls: "pi-wizard-status", text: `Downloading the ${info.short}…` });
    let plan;
    try {
      // Download once per translation; the plan is redone if options changed.
      if (st.completeId !== st.id) { st.complete = await this.plugin.fetchComplete(st.id); st.completeId = st.id; }
      plan = planBible(st.complete, st.options, info.short, TRANSLATIONS.some((t) => t.id === st.id) ? info.name : undefined);
    } catch (e) {
      status.setText(`Couldn't download the ${info.short}. ${e.message || ""}`);
      this.footer(body, { next: null });
      return;
    }
    if (this.state.step !== 3 || !body.isConnected) return; // moved on while downloading
    status.empty();
    const mb = (plan.files.reduce((n, f) => n + f.content.length, 0) / 1e6).toFixed(1);
    const nBooks = st.options.index ? plan.books : 0;
    status.createEl("p", { text: `Creates ${plan.files.length.toLocaleString()} notes in ${plan.base}: ${plan.chapters.toLocaleString()} chapters` +
      (nBooks ? `, ${nBooks} book notes and an index note (${plan.trName})` : "") + `, about ${mb} MB.` });
    status.createEl("p", { cls: "setting-item-description", text: `Passage Index will skip ${plan.base} (it's added to the excluded folders), so the Bible doesn't fill the pane.` });
    const conflicts = this.plugin.nameConflicts(plan);
    if (conflicts.length) {
      const w = status.createDiv({ cls: "pi-wizard-warning" });
      w.createEl("p", { text: `${conflicts.length} note${conflicts.length > 1 ? "s" : ""} elsewhere in your vault already ${conflicts.length > 1 ? "use these names" : "uses one of these names"}, so links like [[${conflicts[0].split("/").pop().replace(/\.md$/, "")}]] could point to either:` });
      const ul = w.createEl("ul");
      for (const c of conflicts.slice(0, 6)) ul.createEl("li", { text: c });
      if (conflicts.length > 6) ul.createEl("li", { text: `…and ${conflicts.length - 6} more` });
      if (st.options.main) w.createEl("p", { text: "To avoid this, go back and turn off \"Main translation\": every name then gets the translation added." });
    }
    // A folder that already has notes the wizard didn't make: say what would be replaced, and
    // hold the Create button until the user agrees.
    const clash = this.plugin.folderClash(plan);
    let agreed = !clash?.replaced.length, started = false;
    let createBtn = null, w = null;
    if (clash) {
      w = status.createDiv({ cls: "pi-wizard-warning" });
      const list = (paths) => {
        const ul = w.createEl("ul");
        for (const p of paths.slice(0, 6)) ul.createEl("li", { text: p });
        if (paths.length > 6) ul.createEl("li", { text: `…and ${paths.length - 6} more` });
      };
      if (clash.replaced.length) {
        w.createEl("p", { text: `${plan.base} already has ${plural(clash.replaced.length, "note")} at the same ${clash.replaced.length > 1 ? "paths" : "path"}. Creating replaces ${clash.replaced.length > 1 ? "them" : "it"}:` });
        list(clash.replaced);
      }
      if (clash.others.length) {
        w.createEl("p", { text: `${plan.base} ${clash.replaced.length ? "also has" : "already has"} ${plural(clash.others.length, clash.replaced.length ? "other file" : "file")}. ${clash.others.length > 1 ? "They're" : "It's"} left alone, but removing this Bible later (Settings → Bible) sends the whole folder to the trash, ${clash.others.length > 1 ? "them" : "it"} included.` });
        list(clash.others);
      }
      w.createEl("p", { text: "To keep them, go back and choose another folder." });
      if (clash.replaced.length) {
        new Setting(w).setName("Replace these notes").addToggle((t) => t.setValue(false).onChange((v) => {
          agreed = v;
          if (!started) createBtn?.setDisabled(!v);
        }));
      }
    }
    const progress = body.createDiv({ cls: "pi-wizard-progress" });
    const footer = this.footer(body, { next: "Create", onNext: () => {
      if (!agreed || started) return;
      started = true;
      w?.querySelectorAll("input").forEach((i) => { i.disabled = true; });
      this.create(plan, progress, body);
    } });
    createBtn = footer.components.find((c) => c.buttonEl?.hasClass("mod-cta")) || null;
    createBtn?.setDisabled(!agreed);
  }

  async create(plan, progress, body) {
    const st = this.state;
    const info = translationInfo(st.id);
    body.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    progress.empty();
    const bar = progress.createEl("progress", { attr: { max: String(plan.files.length), value: "0" } });
    const text = progress.createDiv({ text: "Starting…" });
    this.stop = false;
    const cancel = progress.createEl("button", { text: "Stop" });
    cancel.addEventListener("click", () => { this.stop = true; cancel.disabled = true; });
    const entry = { id: st.id, short: info.short, name: plan.trName, base: plan.base, chapters: plan.chapters,
      options: { ...st.options }, created: localDate() };
    let n = 0;
    try {
      n = await this.plugin.writeBible(plan, entry, (d, t) => { bar.value = d; text.setText(`${d.toLocaleString()} of ${t.toLocaleString()} notes`); }, () => this.stop);
    } catch (e) {
      console.error("Passage Index: Bible wizard failed:", e);
      text.setText(`Something went wrong after ${n} notes: ${e.message || e}`);
      return;
    }
    cancel.remove();
    const done = n === plan.files.length;
    // Also save the hidden copy for the verse pop-up from the same download (no second download),
    // so a Bible added here is ready in the Translations tab too.
    let copied = false;
    if (n && st.complete && st.completeId === st.id) {
      copied = await this.plugin.storeBible(st.id, st.complete, info.short).then(() => true, (e) => { console.error("Passage Index: couldn't save the pop-up copy:", e); return false; });
    }
    text.setText((done ? `Done: ${n.toLocaleString()} notes in ${plan.base}.` : `Stopped after ${n.toLocaleString()} notes. Run the wizard again to finish (it replaces what's there).`) +
      (copied ? ` The ${info.short} is also ready for the verse pop-up (Translations tab).` : ""));
    this.onDone?.();
    new Setting(progress)
      .addButton((b) => b.setButtonText("Close").onClick(() => this.close()))
      .addButton((b) => {
        b.setButtonText(plan.indexPath ? "Open the index" : "Open Revelation 1").setCta().onClick(async () => {
          const target = plan.indexPath || plan.files.find((f) => / 1( \(|\.md)/.test(f.path) && f.path.includes("/Revelation"))?.path;
          const file = target && this.app.vault.getAbstractFileByPath(normalizePath(target));
          if (file instanceof TFile) await this.app.workspace.getLeaf("tab").openFile(file);
          this.close();
        });
        if (!done) b.setDisabled(true);
      });
  }
}

// A note name Passage Index reads back as the passage: Psalms 68v4, Mark 14v62-15v1, Psalms 23.
function noteNameFor(r) {
  let s = `${r.bookName} ${r.c1}`;
  if (r.v1 != null) s += `v${r.v1}`;
  if (r.c2 !== r.c1) s += `-${r.c2}${r.v2 != null ? `v${r.v2}` : ""}`;
  else if (r.v2 != null && r.v2 !== r.v1) s += `-${r.v2}`;
  return s;
}

// Folder names as you type (Obsidian 1.4.10+; without it the field is plain text).
const FolderSuggest = AbstractInputSuggest && class extends AbstractInputSuggest {
  constructor(app, inputEl, onPick) { super(app, inputEl); this.inputEl = inputEl; this.onPick = onPick; }
  getSuggestions(q) {
    q = q.toLowerCase();
    return this.app.vault.getAllLoadedFiles().filter((f) => f instanceof TFolder && f.path.toLowerCase().includes(q))
      .sort((a, b) => a.path.localeCompare(b.path)).slice(0, 50);
  }
  renderSuggestion(f, el) { el.setText(f.path === "/" ? "/ (vault root)" : f.path); }
  selectSuggestion(f) { this.inputEl.value = f.path === "/" ? "" : f.path; this.onPick?.(this.inputEl.value); this.close(); }
};

// Note paths as you type (the rabbit-trails setting).
const FileSuggest = AbstractInputSuggest && class extends AbstractInputSuggest {
  constructor(app, inputEl, onPick) { super(app, inputEl); this.inputEl = inputEl; this.onPick = onPick; }
  getSuggestions(q) {
    q = q.toLowerCase();
    return this.app.vault.getMarkdownFiles().filter((f) => f.path.toLowerCase().includes(q))
      .sort((a, b) => a.path.localeCompare(b.path)).slice(0, 50);
  }
  renderSuggestion(f, el) { el.setText(f.path); }
  selectSuggestion(f) { this.inputEl.value = f.path; this.onPick?.(f.path); this.close(); }
};

const BAD_NAME = /[\\/:*?"<>|#^[\]]/;
const trimSlashes = (s) => s.trim().replace(/^\/+|\/+$/g, "");

// "Set main passage…": writes the main-passage property (the one the note already has, else
// the first in settings) after showing how Passage Index reads the value.
class MainPassageModal extends Modal {
  constructor(app, plugin, file, suggestion) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    const keys = plugin.passageKeys();
    this.key = keys.find((k) => fm?.[k] != null) || keys[0];
    const current = fm?.[this.key];
    this.value = current != null && String(current).trim() ? String(current) : suggestion;
  }

  onOpen() {
    this.titleEl.setText(`Main passage of ${this.file.basename}`);
    const el = this.contentEl;
    el.createDiv({ cls: "setting-item-description",
      text: "The passage this note is about. Passage Index then counts it as a note on that passage: it's listed first under it, the passage no longer shows as a gap, and the note's Intertexts and Connections work." });
    let saveBtn;
    const check = createDiv({ cls: "setting-item-description pi-start-check" });
    const update = () => {
      check.empty();
      const read = this.plugin.reader.parse(this.value.trim());
      this.ok = read.length > 0;
      if (this.ok) {
        check.createDiv({ text: `Passage Index will read this as ${read.map(format).join("; ")}.` });
        check.createDiv({ text: `It adds ${this.key}: ${this.value.trim()} to the note's properties.` });
      } else check.createDiv({ cls: "mod-warning", text: this.value.trim() ? "Passage Index can't read a passage here. Try a form like Rev 3:1-6." : "Enter a passage, e.g. Rev 3:1-6." });
      saveBtn?.setDisabled(!this.ok);
    };
    new Setting(el).setName("Passage").addText((t) => {
      t.setPlaceholder("Rev 3:1-6").setValue(this.value).onChange((v) => { this.value = v; update(); });
      window.setTimeout(() => { t.inputEl.focus(); t.inputEl.select(); }, 0);
      t.inputEl.addEventListener("keydown", (evt) => { if (evt.key === "Enter" && this.ok) { evt.preventDefault(); this.save(); } });
    });
    el.appendChild(check);
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => { saveBtn = b; b.setButtonText("Set").setCta().onClick(() => this.save()); });
    update();
  }

  async save() {
    if (!this.ok) return;
    const value = this.value.trim();
    await this.app.fileManager.processFrontMatter(this.file, (fm) => { fm[this.key] = value; });
    new Notice(`Main passage set: ${value}`);
    this.close();
  }

  onClose() { this.contentEl.empty(); }
}

// "Start a note on Psalms 68:4": name and folder (both editable), what the note will hold
// (a link to the note you came from), and Create. Nothing is written until Create.
class StartNoteModal extends Modal {
  constructor(app, plugin, ref, fromFile) {
    super(app);
    this.plugin = plugin;
    this.ref = ref;
    this.fromFile = fromFile;
    this.name = noteNameFor(ref);
    this.folder = plugin.noteFolderFor(ref, fromFile);
  }

  path() {
    const name = this.name.trim().replace(/\.md$/i, "");
    const dir = trimSlashes(this.folder);
    return normalizePath(dir ? `${dir}/${name}.md` : `${name}.md`);
  }

  // A link back to the note you came from.
  body(path) {
    return this.fromFile ? `From: ${this.app.fileManager.generateMarkdownLink(this.fromFile, path)}

` : "";
  }

  onOpen() {
    const label = format(this.ref);
    this.titleEl.setText(`Start a note on ${label}`);
    this.modalEl.addClass("pi-start-modal");
    const el = this.contentEl;
    let createBtn, openBtn;
    const check = createDiv({ cls: "setting-item-description pi-start-check" });
    const preview = createDiv({ cls: "pi-start-preview" });
    const update = () => {
      const name = this.name.trim();
      check.empty();
      preview.empty();
      this.problem = null;
      this.existing = null;
      if (!name) this.problem = "Enter a name.";
      else if (BAD_NAME.test(name)) this.problem = "A note name can't contain \\ / : * ? \" < > | # ^ [ ]";
      if (!this.problem) {
        const p = this.path();
        const f = this.app.vault.getAbstractFileByPath(p);
        if (f instanceof TFile) { this.existing = f; this.problem = `${p} already exists.`; }
        const read = this.plugin.reader.parseName(name).filter((r) => r.start === 0).map(format);
        check.createDiv({ text: read.length ? `Passage Index will read this note as being about ${read.join("; ")}.`
          : `Passage Index won't find a passage in this name, so the note won't count as being about ${label}.` });
        const dir = trimSlashes(this.folder);
        if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) check.createDiv({ text: `The folder ${dir} doesn't exist yet; it will be created.` });
        preview.createDiv({ cls: "pi-start-preview-label", text: "The new note will contain:" });
        preview.createEl("pre", { text: this.body(p).trim() });
      }
      if (this.problem) check.createDiv({ cls: "mod-warning", text: this.problem });
      createBtn?.setDisabled(!!this.problem);
      openBtn?.buttonEl.toggle(!!this.existing);
    };
    new Setting(el).setName("Name").addText((t) => {
      t.setValue(this.name).onChange((v) => { this.name = v; update(); });
      t.inputEl.addClass("pi-start-name");
      window.setTimeout(() => { t.inputEl.focus(); t.inputEl.select(); }, 0);
      t.inputEl.addEventListener("keydown", (evt) => { if (evt.key === "Enter" && !this.problem) { evt.preventDefault(); this.create(); } });
    });
    new Setting(el).setName("Folder").setDesc("Suggested: where your notes on this book already are, or your folder for new notes.").addText((t) => {
      t.setPlaceholder("(vault root)").setValue(this.folder).onChange((v) => { this.folder = v; update(); });
      if (FolderSuggest) new FolderSuggest(this.app, t.inputEl, (v) => { this.folder = v; update(); });
    });
    el.appendChild(check);
    el.appendChild(preview);
    new Setting(el)
      .addButton((b) => { openBtn = b; b.setButtonText("Open the existing note").onClick(async () => { const f = this.existing; this.close(); if (f) await this.plugin.openResult(f.path, -1); }); })
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => { createBtn = b; b.setButtonText("Create").setCta().onClick(() => this.create()); });
    update();
  }

  async create() {
    if (this.problem || this.busy) return;
    this.busy = true;
    const p = this.path();
    const body = this.body(p);
    this.close();
    try {
      await this.plugin.createStartedNote(p, body);
    } catch (e) {
      console.error("Passage Index: couldn't create the note:", e);
      new Notice(`Passage Index: couldn't create ${p}. ${e.message || ""}`);
    }
  }

  onClose() { this.contentEl.empty(); }
}

// "Save as a rabbit trail": the passage (editable, so it can be narrowed or widened), a line
// on why, and a preview of the line that goes into the rabbit-trails note. Nothing is written
// until Save. You stay where you are.
class RabbitTrailModal extends Modal {
  constructor(app, plugin, ref, fromFile) {
    super(app);
    this.plugin = plugin;
    this.passage = format(ref);
    this.why = "";
    this.fromFile = fromFile;
  }

  line() {
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const why = this.why.trim().replace(/\s+/g, " ");
    const from = this.fromFile ? `from ${this.app.fileManager.generateMarkdownLink(this.fromFile, this.plugin.rabbitPath())}, ` : "";
    return `- ${this.passage.trim()}${why ? ` — ${why}` : ""} (${from}${date})`;
  }

  onOpen() {
    this.titleEl.setText("Save as a rabbit trail");
    this.modalEl.addClass("pi-start-modal");
    const el = this.contentEl;
    const path = this.plugin.rabbitPath();
    let saveBtn;
    const check = createDiv({ cls: "setting-item-description pi-start-check" });
    const preview = createDiv({ cls: "pi-start-preview" });
    const update = () => {
      check.empty();
      preview.empty();
      const r = this.plugin.reader.parse(this.passage.trim())[0];
      this.problem = !this.passage.trim() ? "Enter a passage."
        : !r || r.start !== 0 ? "Passage Index doesn't read a passage at the start of this, so the line wouldn't come back in the pane." : null;
      if (this.problem) check.createDiv({ cls: "mod-warning", text: this.problem });
      const exists = this.app.vault.getAbstractFileByPath(path) instanceof TFile;
      preview.createDiv({ cls: "pi-start-preview-label", text: exists ? `Adds this line to ${path}:` : `Creates ${path} with this line:` });
      preview.createEl("pre", { text: this.line() });
      saveBtn?.setDisabled(!!this.problem);
    };
    const enter = (input) => input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !evt.isComposing) { evt.preventDefault(); this.save(); }
    });
    new Setting(el).setName("Passage").addText((t) => {
      t.setValue(this.passage).onChange((v) => { this.passage = v; update(); });
      enter(t.inputEl);
    });
    new Setting(el).setName("Why").setDesc("What caught your eye, in a line. Optional.").addText((t) => {
      t.setPlaceholder("e.g. why does John join this to Zech 12:10?").onChange((v) => { this.why = v; update(); });
      t.inputEl.addClass("pi-rabbit-why");
      enter(t.inputEl);
      window.setTimeout(() => t.inputEl.focus(), 0);
    });
    el.appendChild(check);
    el.appendChild(preview);
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => { saveBtn = b; b.setButtonText("Save").setCta().onClick(() => this.save()); });
    update();
  }

  async save() {
    if (this.problem || this.busy) return;
    this.busy = true;
    const line = this.line();
    this.close();
    try {
      await this.plugin.appendRabbitTrail(line);
    } catch (e) {
      console.error("Passage Index: couldn't save the rabbit trail:", e);
      new Notice(`Passage Index: couldn't save to ${this.plugin.rabbitPath()}. ${e.message || ""}`);
    }
  }

  onClose() { this.contentEl.empty(); }
}

// Add intertext…: the direction is chosen as a plain sentence ("Acts 13:33 quotes Psalms 2:7–9"),
// so nobody has to work out "quotes" vs "quoted by"; the window writes the line.
const INTERTEXT_KINDS = [
  // [key, relation, reverse]
  ["quotes", "quotes", false], ["alludes to", "alludes to", false], ["echoes", "echoes", false],
  ["quoted by", "quotes", true], ["alluded to by", "alludes to", true], ["echoed by", "echoes", true],
  ["unspecified", "unspecified", false],
];

class IntertextModal extends Modal {
  constructor(app, plugin, file, ref) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.main = plugin.index.files.get(file.path)?.main || [];
    this.passage = ref ? format(ref) : "";
    this.citation = "";
    this.description = "";
    // Start with the likelier direction: an earlier book is usually the one used.
    this.kind = ref && this.main.length && ref.book > this.main[0].book && ref.book <= 66 ? "quoted by" : "quotes";
  }

  here() { return this.main.length ? this.main.map(format).join("; ") : "This note"; }

  sentence(key, other) {
    const here = this.here();
    switch (key) {
      case "quotes": return `${here} quotes ${other}`;
      case "alludes to": return `${here} alludes to ${other}`;
      case "echoes": return `${here} echoes ${other}`;
      case "quoted by": return `${other} quotes ${here}`;
      case "alluded to by": return `${other} alludes to ${here}`;
      case "echoed by": return `${other} echoes ${here}`;
      default: return `${here} and ${other} are connected (kind not said)`;
    }
  }

  line() {
    const [, relation, reverse] = INTERTEXT_KINDS.find(([k]) => k === this.kind);
    return intertextLine({ passage: this.passage, relation, reverse, citation: this.citation, description: this.description });
  }

  hasSection() {
    const names = new Set((this.plugin.settings.intertextHeadings?.length ? this.plugin.settings.intertextHeadings : INTERTEXT_HEADINGS)
      .map((s) => s.trim().toLowerCase()));
    return (this.app.metadataCache.getFileCache(this.file)?.headings || []).some((h) => names.has(h.heading.trim().toLowerCase()));
  }

  onOpen() {
    this.titleEl.setText("Add intertext");
    this.modalEl.addClass("pi-start-modal", "pi-intertext-modal");
    const el = this.contentEl;
    el.createDiv({ cls: "setting-item-description pi-settings-intro",
      text: `Record a text that ${this.main.length ? this.here() : "this note"} quotes, alludes to or echoes, or one that quotes, alludes to or echoes it.` });
    let addBtn, kindSelect;
    const check = createDiv({ cls: "setting-item-description pi-start-check" });
    const summary = createDiv({ cls: "pi-it-summary" });
    const preview = createDiv({ cls: "pi-start-preview" });
    const update = () => {
      check.empty(); summary.empty(); preview.empty();
      const text = this.passage.trim();
      const refs = text ? this.plugin.reader.parse(text) : [];
      const r = refs[0];
      const other = r && r.start === 0 ? format(r) : (text || "the other passage");
      // The direction list reads as sentences with the actual passages in them.
      if (kindSelect) for (const o of kindSelect.options) o.text = this.sentence(o.value, other);
      const overlapsMain = r && this.main.some((m) => m.book === r.book && lo(m) <= hi(r) && lo(r) <= hi(m));
      this.problem = !text ? "Enter the other passage."
        : !r || r.start !== 0 ? "Passage Index doesn't read a passage at the start of this, so the line wouldn't show in the pane."
        : overlapsMain ? `${other} is inside this note's own passage (${this.here()}).` : null;
      if (this.problem) check.createDiv({ cls: "mod-warning", text: this.problem });
      else {
        if (refs.length > 1) check.createDiv({ text: `One passage per line: only ${other} would be read. Add the others one at a time.` });
        const [, , reverse] = INTERTEXT_KINDS.find(([k]) => k === this.kind);
        const dup = (this.plugin.index.files.get(this.file.path)?.intertexts || [])
          .some((x) => x.target.book === r.book && lo(x.target) === lo(r) && hi(x.target) === hi(r) && !!x.reverse === reverse);
        if (dup) check.createDiv({ text: `This note already lists ${other} under Intertexts.` });
        summary.createDiv({ cls: "pi-it-sentence", text: this.sentence(this.kind, other) + "." });
        const [hereLabel, thereLabel] = this.kind === "unspecified" || !reverse ? ["This passage uses", "Used by"] : ["Used by", "This passage uses"];
        summary.createDiv({ cls: "setting-item-description",
          text: `Shows in this note's pane under “${hereLabel}”, and in a note on ${other} under “${thereLabel}”, if you have or write one.` });
      }
      preview.createDiv({ cls: "pi-start-preview-label",
        text: this.hasSection() ? `Adds this line to the Intertexts section of ${this.file.basename}:` : `Adds an Intertexts section to ${this.file.basename} with this line:` });
      preview.createEl("pre", { text: this.line() });
      addBtn?.setDisabled(!!this.problem);
    };
    const enter = (input) => input.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" && !evt.isComposing) { evt.preventDefault(); this.save(); }
    });
    new Setting(el).setName("Other passage").setDesc("One passage, e.g. Acts 13:33.").addText((t) => {
      t.setValue(this.passage).setPlaceholder("e.g. Acts 13:33").onChange((v) => { this.passage = v; update(); });
      enter(t.inputEl);
      if (!this.passage) window.setTimeout(() => t.inputEl.focus(), 0);
    });
    new Setting(el).setName("How they connect").addDropdown((d) => {
      for (const [k] of INTERTEXT_KINDS) d.addOption(k, k);
      d.setValue(this.kind).onChange((v) => { this.kind = v; update(); });
      kindSelect = d.selectEl;
      kindSelect.addClass("pi-it-kind");
      if (this.passage) window.setTimeout(() => kindSelect.focus(), 0);
    });
    new Setting(el).setName("Source").setDesc("Who points it out, with page. Optional.").addText((t) => {
      t.setPlaceholder("e.g. Beale 1999, 259").onChange((v) => { this.citation = v; update(); });
      enter(t.inputEl);
    });
    new Setting(el).setName("Note").setDesc("A few words on the link. Optional.").addText((t) => {
      t.setPlaceholder("e.g. the Davidic covenant").onChange((v) => { this.description = v; update(); });
      t.inputEl.addClass("pi-rabbit-why");
      enter(t.inputEl);
    });
    el.appendChild(check);
    el.appendChild(summary);
    el.appendChild(preview);
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => { addBtn = b; b.setButtonText("Add").setCta().onClick(() => this.save()); });
    update();
  }

  async save() {
    if (this.problem || this.busy) return;
    this.busy = true;
    const line = this.line();
    this.close();
    try {
      await this.plugin.writeIntertext(this.file, line);
    } catch (e) {
      console.error("Passage Index: couldn't add the intertext:", e);
      new Notice(`Passage Index: couldn't add the intertext to ${this.file.basename}. ${e.message || ""}`);
    }
  }

  onClose() { this.contentEl.empty(); }
}

class PassageIndexSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; this.tab = "index"; }

  // Tabs across the top; each draws its own section. The open tab is remembered while
  // Obsidian runs (the pop-up's "+" opens the Translations tab).
  display() {
    const { containerEl } = this;
    containerEl.empty();
    const tabs = [
      ["index", "Index", (el) => this.displayIndex(el)],
      ["topics", "Topics", (el) => this.displayTopics(el)],
      ["pane", "Pane", (el) => this.displayPane(el)],
      ["verse", "Translations", (el) => this.displayVerse(el)],
      ["openin", "Open in", (el) => this.displayOpenIn(el)],
      ["bible", "Bible", (el) => this.displayBible(el)],
    ];
    if (!tabs.some(([id]) => id === this.tab)) this.tab = "index";
    const bar = containerEl.createDiv({ cls: "pi-settings-tabs", attr: { role: "tablist" } });
    for (const [id, name] of tabs) {
      const b = bar.createEl("button", { cls: "pi-settings-tab" + (id === this.tab ? " is-active" : ""), text: name,
        attr: { role: "tab", "aria-selected": String(id === this.tab) } });
      b.addEventListener("click", () => { this.tab = id; this.display(); });
    }
    tabs.find(([id]) => id === this.tab)[2](containerEl.createDiv({ cls: "pi-settings-body" }));
  }

  // Closing settings after changing what gets indexed rebuilds the index, with a notice.
  hide() {
    super.hide?.();
    if (!this.needsRebuild) return;
    this.needsRebuild = false;
    const notice = new Notice("Passage Index: settings changed, re-reading your notes…", 0);
    this.plugin.buildIndex().then(() => {
      notice.setMessage(`Passage Index: index rebuilt (${this.plugin.lastBuild || "done"}).`);
      window.setTimeout(() => notice.hide(), 4000);
    });
  }

  // What gets indexed, and how references are read. Changes here take effect when settings
  // close (hide() rebuilds).
  displayIndex(el) {
    const changed = () => { this.needsRebuild = true; };
    el.createDiv({ cls: "setting-item-description pi-settings-intro",
      text: "Changes on this tab take effect when you close settings: Passage Index re-reads your notes then, and tells you when it's done." });
    new Setting(el)
      .setName("Excluded folders")
      .setDesc("Passage Index's own list. One folder per line; folders inside them are excluded too. Notes here are never indexed. Bibles you add from the Bible tab are listed here for you. If you keep Bible text from somewhere else (another plugin, an imported Bible), add its folder, or every verse in it will crowd the pane.")
      .addTextArea((t) => {
        t.setValue(this.plugin.settings.excludedFolders.join("\n"));
        t.inputEl.rows = 6;
        t.onChange(async (v) => {
          this.plugin.settings.excludedFolders = v.split("\n").map((s) => s.trim()).filter(Boolean);
          await this.plugin.saveSettings();
          changed();
        });
      });
    const obList = (this.app.vault.getConfig?.("userIgnoreFilters") || []).filter((f) => typeof f === "string" && f.trim());
    new Setting(el)
      .setName("Also skip Obsidian's excluded files")
      .setDesc(createFragment((d) => {
        d.appendText("Notes that Obsidian's Excluded files list (Settings → Files and links) matches are not indexed either. ");
        d.appendText(obList.length
          ? `That list has ${obList.length} ${obList.length === 1 ? "entry" : "entries"} now: ${obList.slice(0, 6).join(", ")}${obList.length > 6 ? ", …" : ""}. `
          : "That list is empty now. ");
        d.appendText("Changes to it are picked up on their own.");
      }))
      .addToggle((t) => t.setValue(this.plugin.settings.obsidianExcluded !== false)
        .onChange(async (v) => { this.plugin.settings.obsidianExcluded = v; await this.plugin.saveSettings(); changed(); }));
    new Setting(el)
      .setName("Not references")
      .setDesc("One phrase per line. Text that looks like a passage but isn't one, such as the title of a book you cite: for Mathews, Genesis 1–11:26, add \"Genesis 1–11:26\". Hyphens and dashes match each other; case is ignored.")
      .addTextArea((t) => {
        t.setValue((this.plugin.settings.ignorePhrases || []).join("\n"));
        t.inputEl.rows = 4;
        t.onChange(async (v) => {
          this.plugin.settings.ignorePhrases = v.split("\n").map((s) => s.trim()).filter(Boolean);
          await this.plugin.saveSettings();
          changed();
        });
      });
    new Setting(el)
      .setName("Ignore property")
      .setDesc("Frontmatter property listing references a note cites only in passing, e.g. pi-ignore: [Acts 11:28, Acts 25:27]. The note gets no group for them, and it won't appear under them in other notes. A chapter (Acts 11) covers all its verses. Tip: right-click a reference in a note to add it.")
      .addText((t) => t.setPlaceholder("pi-ignore").setValue(this.plugin.settings.ignoreProperty || "")
        .onChange(async (v) => { this.plugin.settings.ignoreProperty = v.trim(); await this.plugin.saveSettings(); changed(); }));
    new Setting(el)
      .setName("Main passage property")
      .setDesc("The frontmatter property that gives a note's main passage, the passage the note is about, when its name doesn't start with one: e.g. passage: Rev 3:1-6. If your notes already have such a property under another name (ref, reference, scripture), enter it here. Several names, separated by commas, are tried in order.")
      .addText((t) => t.setPlaceholder("passage").setValue(this.plugin.settings.passageProperty || "")
        .onChange(async (v) => { this.plugin.settings.passageProperty = v.trim(); await this.plugin.saveSettings(); changed(); }));
    new Setting(el)
      .setName("Intertexts headings")
      .setDesc("One heading per line. A heading with one of these names, at any level, starts a note's Intertexts section; the pane's Intertexts section reads the list under it. The whole heading must match; case is ignored. Leave empty to use Intertexts and Intertext.")
      .addTextArea((t) => {
        t.setPlaceholder(INTERTEXT_HEADINGS.join("\n"));
        t.setValue((this.plugin.settings.intertextHeadings || []).join("\n"));
        t.inputEl.rows = 3;
        t.onChange(async (v) => {
          this.plugin.settings.intertextHeadings = v.split("\n").map((s) => s.trim().replace(/^#+\s*/, "")).filter(Boolean);
          await this.plugin.saveSettings();
          changed();
        });
      });
    new Setting(el)
      .setName("Rebuild index")
      .setDesc("Re-read every note now. You rarely need this: notes are re-read as you edit them, and settings changes rebuild on their own. Use it if the pane ever looks out of date.")
      .addButton((b) => b.setButtonText("Rebuild").onClick(async () => {
        b.setDisabled(true).setButtonText("Rebuilding…");
        this.needsRebuild = false;
        await this.plugin.buildIndex();
        b.setDisabled(false).setButtonText("Rebuild");
        new Notice(`Passage Index: index rebuilt (${this.plugin.lastBuild || "done"}).`);
      }));
  }

  // What the pane shows, and opening results.
  displayPane(el) {
    const sec = new Setting(el)
      .setName("Group passages by section (pericopes)")
      .setDesc("Each translation divides the text into its own sections (pericopes), each with a heading such as \"The Triumphal Entry\". Turn this on to group the pane's passages under those headings. Only three translations offer their headings for free use: BSB, LEB and TCENT (New Testament only). You can pick any of them, whatever translation you read. The one you pick must be downloaded first, in the Translations tab; you don't have to use it in the pop-up. A heading appears only when two or more passages fall in the same section; a passage alone in its section shows the heading when you point at it.");
    sec.addDropdown(async (d) => {
      const s = this.plugin.settings;
      d.addOption("", "Off");
      const ids = await this.plugin.downloadedBibles();
      for (const t of TRANSLATIONS.filter((x) => x.sections)) {
        d.addOption(t.id, `${t.short} — ${t.name}${ids.includes(t.id) ? "" : " (not downloaded)"}`);
      }
      if (s.sectionsFrom && !TRANSLATIONS.some((x) => x.sections && x.id === s.sectionsFrom)) d.addOption(s.sectionsFrom, `${translationInfo(s.sectionsFrom).short} (no usable headings)`);
      d.setValue(s.sectionsFrom || "");
      d.onChange(async (v) => { s.sectionsFrom = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); });
    });
    // The chapter-only toggle only works with broad hiding on (the pane hides both or neither),
    // so it and the slider show only then.
    const s = this.plugin.settings;
    const redraw = () => { el.empty(); this.displayPane(el); };
    new Setting(el)
      .setName("Hide broad matches")
      .setDesc("Hide notes that only cite a wide passage around this one (e.g. Mark 1–8 when you're on Mark 4:3). To see hidden notes, click the filter button at the top of the pane; that shows them only until you click it again, and doesn't change this setting.")
      .addToggle((t) => t.setValue(s.hideBroad)
        .onChange(async (v) => { s.hideBroad = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); redraw(); }));
    if (s.hideBroad) {
      new Setting(el)
        .setName("Broad means more than … chapters")
        .setDesc("A passage wider than this many chapters counts as broad. Default: 2.")
        .addSlider((x) => x.setLimits(1, 10, 1).setValue(s.broadChapters).setDynamicTooltip()
          .onChange(async (v) => { s.broadChapters = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
      new Setting(el)
        .setName("Hide chapter-only mentions")
        .setDesc("Hide notes that mention only the chapter, with no verse (e.g. Matt 24 when you're on Matt 24:3). The filter button shows these too.")
        .addToggle((t) => t.setValue(s.hideChapter)
          .onChange(async (v) => { s.hideChapter = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
    }
    new Setting(el)
      .setName("Other passages: only notes about them")
      .setDesc("In each passage group except the note's own passage, list only the notes about that passage (tagged about). The notes that just cite it fold into a line, \"2 more notes cite it — show\"; they're also listed in the about note's own pane. A group with no about note lists everything.")
      .addToggle((t) => t.setValue(s.aboutOnly !== false)
        .onChange(async (v) => { s.aboutOnly = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
    new Setting(el)
      .setName("Show Intertexts")
      .setDesc("Show the Intertexts section in the Index tab. Turning it off only hides the section: your Intertexts lines stay in your notes, and Add intertext… still works from the right-click menu and the command.")
      .addToggle((t) => t.setValue(s.showIntertexts !== false)
        .onChange(async (v) => { s.showIntertexts = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
    new Setting(el)
      .setName("Show Topics")
      .setDesc("Show the Topics section in the Index tab. Topic notes still appear in the passage groups, tagged topic.")
      .addToggle((t) => t.setValue(s.showTopics !== false)
        .onChange(async (v) => { s.showTopics = v; await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
    new Setting(el)
      .setName("Rabbit trails note")
      .setDesc("Right-click a passage in the pane and choose \"Save as a rabbit trail…\" to note it for later. Each one is a line in this note (made on the first save): the passage, why, and the note you were in. The pane shows the line again in notes that touch that passage, and the Rabbit trails tab lists them all. Delete the line when you're done with it. This note is read even if it's in an excluded folder.")
      .addText((t) => {
        // Applied when you leave the field (or press Enter), not on every key: each change
        // re-reads the old and new notes, and a half-typed path would briefly become the note.
        t.setPlaceholder(DEFAULTS.rabbitTrails).setValue(this.plugin.settings.rabbitTrails || "");
        t.inputEl.addEventListener("change", () => {
          if (t.getValue().trim() !== (this.plugin.settings.rabbitTrails || "").trim()) this.plugin.setRabbitPath(t.getValue());
        });
        if (FileSuggest) new FileSuggest(this.app, t.inputEl, (v) => this.plugin.setRabbitPath(v));
      });
    new Setting(el)
      .setName("Highlight duration")
      .setDesc("Seconds the reference stays highlighted after opening a result.")
      .addSlider((s) => s.setLimits(1, 10, 1).setValue(this.plugin.settings.flashSeconds).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.flashSeconds = v; await this.plugin.saveSettings(); }));
    // Hover previews of results and topics use Obsidian's Page preview, which decides whether
    // Ctrl is needed. Point there rather than duplicating the setting.
    new Setting(el)
      .setName("Hover previews")
      .setDesc("Hold Ctrl (Cmd on a Mac) and point at a note in the pane to see a preview of it. To preview without holding a key, click the button and turn off Passage Index in Page preview.")
      .addButton((b) => b.setButtonText("Open Page preview settings").onClick(() => {
        const pp = this.app.internalPlugins?.getPluginById?.("page-preview");
        if (!pp?.enabled) { new Notice("Page preview is turned off under Core plugins."); return; }
        this.app.setting?.openTabById?.("page-preview");
      }));

    new Setting(el).setName("Connections").setHeading();
    new Setting(el)
      .setName("Leave out notes whose property")
      .setDesc("Index notes, such as a book's index or the book note itself, gather the references of your other notes, so they would make almost every connection look shared. Notes with one of the values below in this frontmatter property are left out, and the pane calls them index notes.")
      .addText((t) => t.setPlaceholder("type").setValue(this.plugin.settings.hubProperty || "")
        .onChange(async (v) => { this.plugin.settings.hubProperty = v.trim(); await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
    new Setting(el)
      .setName("Has one of these values")
      .setDesc("Separated by commas, e.g. index, book. Upper/lower case and a leading # are ignored. Leave empty to keep every note.")
      .addText((t) => t.setPlaceholder("index, book").setValue((this.plugin.settings.hubValues || []).join(", "))
        .onChange(async (v) => {
          this.plugin.settings.hubValues = v.split(",").map((s) => s.trim()).filter(Boolean);
          await this.plugin.saveSettings();
          this.plugin.refreshViews();
        }));
  }

  // Bible wizard: open it, and manage the Bibles it has written (open, regenerate, remove).
  displayBible(el) {
    el.empty();
    const redraw = () => this.displayBible(el);
    new Setting(el)
      .setName("Add a Bible to your vault")
      .setDesc("Optional. Writes a whole translation into your vault as notes: one note per chapter, with each verse a small heading you can link to, e.g. [[Revelation 1#12]]. The notes work with the Bible Linker and Local Bible Ref plugins. This is separate from the hidden copies in the Translations tab.")
      .addButton((b) => b.setButtonText("Open the wizard…").setCta().onClick(() => new BibleWizard(this.app, this.plugin, redraw).open()));
    new Setting(el)
      .setName("Verse numbers")
      .setDesc("How verse numbers look in your Bible's chapter notes. Links like [[Genesis 1#3]] work with every choice. \"As headings\" leaves the look to your theme.")
      .addDropdown((d) => d
        .addOption("margin", "In the margin")
        .addOption("inline", "At verse start")
        .addOption("heading", "As headings")
        .setValue(this.plugin.settings.verseNumbers || "margin")
        .onChange(async (v) => { this.plugin.settings.verseNumbers = v; await this.plugin.saveSettings(); this.plugin.applyVerseStyle();
          this.plugin.verseExt.length = 0; this.plugin.verseExt.push(verseNumberExtension(this.plugin)); this.app.workspace.updateOptions(); }));
    new Setting(el)
      .setName("Open Bible chapters in reading view")
      .setDesc("Chapter, book and index notes open in reading view. You can still switch to editing; that note stays in editing until you open another chapter.")
      .addToggle((t) => t.setValue(this.plugin.settings.bibleReadingView)
        .onChange(async (v) => { this.plugin.settings.bibleReadingView = v; await this.plugin.saveSettings(); }));
    new Setting(el)
      .setName("Keep Bibles out of search")
      .setDesc("Adds each Bible's folder to Obsidian's Excluded files (Settings → Files and links), so searching for a reference finds your notes, not every verse. Excluded notes are also left out of the graph and shown lower in the quick switcher and link suggestions; links to them still work. Turning this off removes only the folders Passage Index added.")
      .addToggle((t) => t.setValue(this.plugin.settings.hideBiblesFromSearch)
        .onChange(async (v) => { this.plugin.settings.hideBiblesFromSearch = v; await this.plugin.syncSearchExclusions(); }));

    const bibles = this.plugin.settings.bibles || [];
    if (!bibles.length) {
      el.createDiv({ cls: "setting-item-description pi-settings-empty", text: "No Bible in this vault yet." });
      return;
    }
    new Setting(el).setName("In this vault").setHeading();
    // Two-click confirm for actions that replace or remove notes.
    const confirmButton = (b, label, confirmLabel, action) => {
      let armed = false;
      b.setButtonText(label).onClick(async () => {
        if (!armed) {
          armed = true;
          b.setButtonText(confirmLabel).setWarning();
          window.setTimeout(() => { if (armed) { armed = false; b.setButtonText(label); b.buttonEl.removeClass("mod-warning"); } }, 4000);
          return;
        }
        armed = false;
        b.setDisabled(true);
        await action();
        redraw();
      });
    };
    for (const entry of bibles) {
      const folder = this.app.vault.getAbstractFileByPath(normalizePath(entry.base));
      new Setting(el)
        .setName(`${entry.short}: ${entry.name}${entry.options?.main ? " (main)" : ""}`)
        .setDesc(folder ? `${entry.base} · ${entry.chapters} chapters · made ${entry.created}` : `${entry.base} is missing (moved or deleted?).`)
        .addButton((b) => b.setButtonText("Open").onClick(async () => {
          const idx = (this.app.vault.getAbstractFileByPath(normalizePath(entry.base)) instanceof TFolder)
            && this.app.vault.getMarkdownFiles().find((f) => f.path.startsWith(entry.base + "/") && f.parent?.path === entry.base);
          if (idx) await this.app.workspace.getLeaf("tab").openFile(idx);
          else new Notice(`Passage Index: no index note in ${entry.base}.`);
        }))
        .addButton((b) => confirmButton(b, "Regenerate", `Yes, regenerate the ${entry.short}`, () => this.plugin.regenerateBible(entry)))
        .addButton((b) => confirmButton(b, "Remove", `Yes, remove the ${entry.short}`, () => this.plugin.removeBible(entry)));
    }
    el.createDiv({ cls: "setting-item-description", text: "Regenerate downloads the translation again and rewrites its notes, replacing anything you've written in them. Remove moves the translation's folder to the trash." });
  }

  // Which notes count as topics (read live; no rebuild needed).
  displayTopics(el) {
    el.createDiv({ cls: "setting-item-description pi-settings-intro", text: "Topic notes are notes about a subject rather than a passage. In the pane, the Topics section lists every topic note that shares a passage with the note you're viewing; topics you haven't linked yet come first. Results that are topic notes get a \"topic\" tag. Changes here take effect right away." });
    new Setting(el)
      .setName("Topic property")
      .setDesc("The frontmatter property that marks a topic note: e.g. type (for type: topic) or tags (for tags: [topic]). Only frontmatter is read; a #topic tag in the body of a note doesn't count. Leave empty to use folders only.")
      .addText((t) => t.setPlaceholder("type").setValue(this.plugin.settings.topicProperty || "")
        .onChange(async (v) => { this.plugin.settings.topicProperty = v.trim(); await this.plugin.saveSettings(); this.plugin.refreshViews(); }));
    new Setting(el)
      .setName("Topic values")
      .setDesc("Values of that property that mean \"topic\", separated by commas (e.g. topic, concept, theme). Upper/lower case and a leading # are ignored.")
      .addText((t) => t.setPlaceholder("topic").setValue((this.plugin.settings.topicValues || []).join(", "))
        .onChange(async (v) => {
          this.plugin.settings.topicValues = v.split(",").map((s) => s.trim()).filter(Boolean);
          await this.plugin.saveSettings();
          this.plugin.refreshViews();
        }));
    new Setting(el)
      .setName("Topic folders")
      .setDesc("One folder per line. Every note in these folders, including subfolders, counts as a topic, whatever its properties say.")
      .addTextArea((t) => {
        t.setValue((this.plugin.settings.topicFolders || []).join("\n"));
        t.inputEl.rows = 3;
        t.onChange(async (v) => {
          this.plugin.settings.topicFolders = v.split("\n").map((s) => s.trim()).filter(Boolean);
          await this.plugin.saveSettings();
          this.plugin.refreshViews();
        });
      });
  }

  // Translations tab: pop-up on/off, closing, translation, and downloads. Drawn in its own container so
  // it can redraw itself (after a download or delete) without redrawing the whole tab.
  // "Open in…": which outside tools appear when you right-click a passage heading or use the
  // pop-up's button, and an optional version for each.
  displayOpenIn(el) {
    const s = this.plugin.settings;
    s.openIn = Object.assign({}, DEFAULTS.openIn, s.openIn);
    s.openInVersion = Object.assign({}, s.openInVersion);
    el.createDiv({ cls: "setting-item-description pi-settings-intro",
      text: "Right-click a passage heading in the pane, or click the arrow in the verse pop-up, to open the passage on another Bible site or app. Turn on the ones you want in that menu. Logos opens the app if it's installed, otherwise the Logos website." });
    const site = "Leave blank for the site's default.";
    const hints = { logos: "e.g. esv, nasb95. Leave blank for your Logos default.", biblegateway: `e.g. ESV, NIV. ${site}`,
      blb: `e.g. KJV, ESV. ${site}`, step: `e.g. ESV, NIV. ${site}` };
    for (const t of OPEN_IN) {
      new Setting(el).setName(t.name).setDesc(`Version to open, ${hints[t.id]}`)
        .addText((x) => x.setPlaceholder("default").setValue(s.openInVersion[t.id] || "")
          .onChange(async (v) => { s.openInVersion[t.id] = v.trim(); await this.plugin.saveSettings(); }))
        .addToggle((x) => x.setValue(!!s.openIn[t.id])
          .onChange(async (v) => { s.openIn[t.id] = v; await this.plugin.saveSettings(); }));
    }
  }

  async displayVerse(el) {
    el.empty();
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    new Setting(el)
      .setName("Show the verse pop-up")
      .setDesc("Hold Ctrl (Cmd on a Mac) and hover a passage in the pane to read its text.")
      .addToggle((t) => t.setValue(s.versePopup).onChange(async (v) => { s.versePopup = v; await save(); }));
    new Setting(el)
      .setName("Close when Ctrl is released")
      .setDesc("Off: the pop-up stays until the pointer moves away, so you can let go of Ctrl and keep reading.")
      .addToggle((t) => t.setValue(s.closeOnCtrlRelease).onChange(async (v) => { s.closeOnCtrlRelease = v; await save(); }));

    const downloaded = await this.plugin.downloadedBibles();
    const has = (id) => downloaded.includes(id);
    const known = TRANSLATIONS.some((t) => t.id === s.bibleTranslation);
    // These copies and the wizard's Bible notes are different things; say so.
    el.createDiv({ cls: "setting-item-description pi-settings-intro",
      text: "These are small hidden copies of translations, used by the verse pop-up and by the pane's sections. They're kept in the plugin folder, not as notes. To put a whole Bible into your vault as notes, use the Bible tab." });
    const info = translationInfo(s.bibleTranslation);

    // Translation: grouped list, "✓" marks downloaded ones; "Other" takes any API id.
    new Setting(el)
      .setName("Pop-up translation")
      .setDesc("The translation the pop-up opens with. Picking one you don't have yet offers to download it. Ones you already have are marked ✓.")
      .addDropdown((d) => {
        fillTranslationSelect(d.selectEl, has, s.bibleTranslation);
        d.onChange(async (v) => {
          if (v === "__other") { s.bibleTranslation = ""; } else s.bibleTranslation = v;
          await save();
          this.displayVerse(el);
        });
      });

    if (!known) {
      new Setting(el)
        .setName("Translation ID")
        .setDesc(createFragment((f) => {
          f.appendText("Any ID from the Free Use Bible API's ");
          f.createEl("a", { text: "list of translations", href: "https://bible.helloao.org/api/available_translations.json" });
          f.appendText(" (e.g. eng_kjv, or another language). Letters, digits, - and _ only.");
        }))
        .addText((t) => t.setPlaceholder("eng_kjv").setValue(s.bibleTranslation).onChange(async (v) => {
          s.bibleTranslation = v.trim();
          await save();
        }));
    }

    // The chosen translation, when not downloaded yet: license and Download.
    const id = s.bibleTranslation;
    if (id && !has(id)) {
      new Setting(el)
        .setName(`${info.short}: not downloaded`)
        .setDesc(createFragment((f) => {
          f.appendText(LICENSES[info.license] + " ");
          if (info.url) f.createEl("a", { text: "Terms", href: info.url });
          f.createEl("br");
          f.appendText("Downloads from bible.helloao.org (about 4–9 MB). Passage Index goes online only when you click Download.");
        }))
        .addButton((b) => b.setButtonText("Download").setCta().onClick(async () => {
          b.setDisabled(true).setButtonText("Downloading…");
          await this.plugin.downloadBible(id);
          this.displayVerse(el);
        }));
    }

    // Every downloaded translation, one line each: what it's used for, its license, refresh, delete.
    new Setting(el).setName("Downloaded translations").setHeading();
    if (!downloaded.length) {
      el.createDiv({ cls: "setting-item-description pi-settings-empty", text: "None yet." });
      return;
    }
    el.createDiv({ cls: "setting-item-description pi-settings-intro",
      text: "Switch between these with the tabs in the pop-up. Deleting one used for sections turns sections off until you pick another in the Pane tab." });
    for (const d of downloaded) {
      const t = translationInfo(d);
      const forPopup = d === id, forSections = d === s.sectionsFrom;
      const row = new Setting(el)
        .setName(createFragment((f) => {
          f.appendText(`${t.short} · ${t.name}`);
          if (forPopup) f.createSpan({ cls: "pi-tag", text: "pop-up" });
          if (forSections) f.createSpan({ cls: "pi-tag", text: "sections" });
        }))
        .setDesc(createFragment((f) => {
          f.appendText((LICENSES[t.license] || "") + " ");
          if (t.url) f.createEl("a", { text: "Terms", href: t.url });
        }));
      row.addExtraButton((b) => b.setIcon("refresh-cw").setTooltip(`Download a fresh copy of the ${t.short} (only needed if the source is updated)`)
        .onClick(async () => { b.setDisabled(true); await this.plugin.downloadBible(d); this.displayVerse(el); }));
      row.addExtraButton((b) => b.setIcon("trash").setTooltip(`Delete the ${t.short}`)
        .onClick(async () => {
          const go = async () => {
            if (forSections) { s.sectionsFrom = ""; await save(); }
            await this.plugin.deleteBible(d);
            this.plugin.refreshViews();
            this.displayVerse(el);
          };
          if (forSections) new ConfirmModal(this.app, `Delete the ${t.short}?`,
            `The pane's sections use the ${t.short}. Deleting it turns sections off until you pick another translation in the Pane tab.`,
            `Delete ${t.short}`, go).open();
          else await go();
        }));
    }
  }
}

// A small yes/no dialog.
// Remove this intertext…: shows the line (and the one at the other end, if the link is recorded
// in both notes) before deleting anything.
class RemoveIntertextModal extends Modal {
  constructor(app, plugin, row, partners) { super(app); this.plugin = plugin; this.row = row; this.partners = partners; }
  onOpen() {
    this.titleEl.setText("Remove this intertext?");
    const el = this.contentEl;
    const name = (p) => p.split("/").pop().replace(/\.md$/, "");
    const show = (item) => {
      el.createDiv({ cls: "pi-start-preview-label", text: `In ${name(item.path)}:` });
      el.createDiv({ cls: "pi-start-preview" }).createEl("pre", { text: item.lineText });
    };
    show(this.row);
    const both = this.partners.length > 0;
    if (both) {
      el.createEl("p", { cls: "setting-item-description",
        text: "The same link is also recorded at the other end. Remove only the line above and the pane keeps listing the link from the other one:" });
      this.partners.forEach(show);
    }
    const run = async (items) => {
      this.close();
      let n = 0;
      for (const it of items) if (await this.plugin.removeLine(it)) n++;
      new Notice(n === items.length ? (n > 1 ? `Intertext removed from ${n} notes` : "Intertext removed")
        : "Passage Index: a line had changed; not everything was removed.");
    };
    const s = new Setting(el).addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
    if (both) {
      s.addButton((b) => b.setButtonText(`Only in ${name(this.row.path)}`).onClick(() => run([this.row])));
      s.addButton((b) => b.setButtonText("Remove both").setWarning().onClick(() => run([this.row, ...this.partners])));
    } else s.addButton((b) => b.setButtonText("Remove").setWarning().onClick(() => run([this.row])));
  }
  onClose() { this.contentEl.empty(); }
}

// Remove (done with it): shows the saved line before deleting it.
class RemoveRabbitTrailModal extends Modal {
  constructor(app, plugin, item) { super(app); this.plugin = plugin; this.item = item; }
  onOpen() {
    this.titleEl.setText("Remove this rabbit trail?");
    const el = this.contentEl;
    el.createDiv({ cls: "pi-start-preview-label", text: `In ${this.item.path.split("/").pop().replace(/\.md$/, "")}:` });
    el.createDiv({ cls: "pi-start-preview" }).createEl("pre", { text: this.item.lineText });
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText("Remove").setWarning().onClick(async () => {
        this.close();
        const done = await this.plugin.removeLine(this.item);
        new Notice(done ? "Rabbit trail removed" : "Passage Index: that line has changed; nothing removed.");
      }));
  }
  onClose() { this.contentEl.empty(); }
}

class ConfirmModal extends Modal {
  constructor(app, title, text, yes, onYes) { super(app); this.t = title; this.x = text; this.yes = yes; this.onYes = onYes; }
  onOpen() {
    this.titleEl.setText(this.t);
    this.contentEl.createEl("p", { text: this.x });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText(this.yes).setWarning().onClick(async () => { this.close(); await this.onYes(); }));
  }
  onClose() { this.contentEl.empty(); }
}

export default PassageIndexPlugin;
