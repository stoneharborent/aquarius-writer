import { create } from "zustand";
import { parse, stringifyRaw } from "@/lib/frontmatter";
import { vault } from "@/lib/vault";
import { recordAutoVersion, takeSnapshotDurable } from "@/lib/vault/aux";
import { countWords } from "@/lib/words";
import { useConflict } from "@/state/conflictStore";
import { notices } from "@/state/noticeStore";
import { useSessions } from "@/state/sessionsStore";
import type { DocFrontMatter, FileStamp } from "@/types/vault";

export type SaveStatus = "clean" | "dirty" | "saving" | "saved" | "error" | "conflict";

interface OpenDoc {
  workflowId: string;
  path: string;
  raw: string; // full file content (with frontmatter)
  body: string;
  frontmatter: DocFrontMatter;
  /**
   * The frontmatter block exactly as it was read, or null when the file has
   * none. Saves write this back verbatim: the editor edits prose, never
   * metadata, and the parsed object above is lossy (AW-003).
   */
  fmRaw: string | null;
  status: SaveStatus;
  lastSavedAt?: number;
  /**
   * The file as it was when this buffer last agreed with the disk — set on
   * open and after every successful save.
   *
   * This is the whole conflict mechanism (docs/PARITY.md row 9). Every save
   * carries it, and the backend refuses the write if what is on disk has
   * stopped matching. Undefined only while a document is being opened.
   */
  baseline?: FileStamp;
  /** debounce timer id */
  timer?: ReturnType<typeof setTimeout>;
  /**
   * Edit revision. Bumped by every `edit`; a save completion may only
   * acknowledge the revision it actually wrote (AW-004).
   */
  rev: number;
  /** The revision the disk is known to hold. `rev === savedRev` is "nothing unsaved". */
  savedRev: number;
  /**
   * Identity of this buffer instance. Survives `remapPath`, dies with `evict`,
   * so a save that started against an older buffer at the same path cannot
   * acknowledge a newer one.
   */
  seq: number;
}

/** Which version of a conflicted document to keep. */
export type Resolution = "keepMine" | "takeTheirs" | "saveMineAsCopy";

interface EditorState {
  docs: Record<string, OpenDoc>;
  open: (workflowId: string, path: string) => Promise<void>;
  edit: (path: string, body: string) => void;
  flushSave: (path: string) => Promise<void>;
  /**
   * Save every open buffer at or under `prefix` right now — the file itself,
   * or every document inside it when `prefix` is a folder.
   *
   * The half of a rename/move that has to happen *before* the file leaves its
   * old path: a debounced save that fires afterwards would write the writer's
   * unsaved paragraph back to a path that no longer exists, quietly recreating
   * the file they just moved.
   */
  flushUnder: (prefix: string) => Promise<void>;
  /**
   * Save every buffer with unsaved text, in every workflow. Resolves to the
   * paths that still hold unsaved text afterwards — a failed write, or a
   * conflict waiting on the dialog. The close barrier in `App.tsx` refuses to
   * let the window go while that list is non-empty (AW-006).
   */
  flushAll: () => Promise<{ unsaved: string[] }>;
  /**
   * A workflow is being closed or switched away from: save what it has open
   * and drop its buffers. Buffers are keyed by path alone, so a chapter at
   * `Drafts/Ch_01.md` in the next vault must not find the last vault's text
   * sitting under its key (AW-001).
   */
  releaseWorkflow: (workflowId: string) => Promise<void>;
  /**
   * Follow a rename or move: re-key the open buffers at or under `from` to
   * their new paths. Without this a renamed document's editor is orphaned —
   * still on screen, still holding text, saving to a path nothing points at.
   *
   * Call `flushUnder(from)` first; this cancels any timer it finds, on the
   * assumption that whatever was pending has already been written.
   */
  remapPath: (from: string, to: string) => void;
  /** Drop an open doc WITHOUT saving — cancels the debounced save so a
   * pending flush can't resurrect a deleted file or clobber a restore. */
  evict: (path: string) => void;
  /**
   * The vault changed on disk. Check every open buffer against it: a clean one
   * quietly reloads, a dirty one raises the conflict dialog.
   *
   * This is the Swift trigger (SWIFT-AUDIT §2.3) — the writer is told the
   * moment the file moves under them, not eight hundred milliseconds later
   * when their next keystroke happens to save.
   */
  reconcile: (workflowId: string) => Promise<void>;
  /**
   * Apply one of the three answers the conflict dialog offers.
   *
   * Whichever version a choice discards is written into the document's version
   * history *first*, and that write is awaited: if the snapshot cannot be
   * stored, the resolution does not happen and this rejects, so the dialog
   * stays up with every character intact (AW-002, AW-005).
   */
  resolveConflict: (path: string, choice: Resolution) => Promise<void>;
}

/** The open document at `prefix`, plus everything inside it when it's a folder. */
function pathsUnder(docs: Record<string, OpenDoc>, prefix: string): string[] {
  return Object.keys(docs).filter((p) => p === prefix || p.startsWith(`${prefix}/`));
}

const SAVE_DEBOUNCE = 800;

/** The exact text a buffer would write: the original frontmatter block plus body. */
function serialize(doc: OpenDoc): string {
  return stringifyRaw(doc.fmRaw, doc.body);
}

/** A document with unsaved text in it — the state a conflict matters in. */
function isDirty(doc: OpenDoc): boolean {
  return doc.rev !== doc.savedRev;
}

/**
 * `Drafts/Ch_03.md` → `Drafts/Ch_03.conflict.md`, and the kind to create it as.
 *
 * The Swift app writes `*.conflict.md` (SWIFT-AUDIT §2.3); a screenplay keeps
 * its own extension instead, because a `.fountain` file renamed to `.md` stops
 * opening in the screenplay editor. De-duplication is the backend's job — a
 * second unresolved conflict lands on "Ch_03.conflict 2.md".
 */
function conflictCopyName(path: string): { parent: string; name: string; kind: "markdown" | "fountain" } {
  const slash = path.lastIndexOf("/");
  const parent = slash < 0 ? "" : path.slice(0, slash);
  const file = slash < 0 ? path : path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const kind = /\.fountain$/i.test(file) ? "fountain" : "markdown";
  return { parent, name: `${stem}.conflict`, kind };
}

/** Saves in flight, one per path. Never two writes to the same file at once. */
const inflight = new Map<string, Promise<void>>();
/** Opens in flight, so two clicks on the same row read the file once. */
const opening = new Map<string, { workflowId: string; promise: Promise<void> }>();
const releasing = new Set<string>();
let nextSeq = 1;

export const useEditor = create<EditorState>((set, get) => ({
  docs: {},

  async open(workflowId, path) {
    if (releasing.has(workflowId)) return;
    const pending = opening.get(path);
    if (pending) {
      if (pending.workflowId === workflowId) return pending.promise;
      // Another vault's read is not an answer to this request. Let it finish,
      // then re-evaluate ownership rather than displaying its buffer as ours.
      await pending.promise.catch(() => {});
      return get().open(workflowId, path);
    }
    const existing = get().docs[path];
    if (existing && existing.workflowId === workflowId) return;

    const run = (async () => {
      if (existing) {
        // Another vault's chapter is still parked under this key. Its text
        // belongs to that vault: write it there, then make room. If it will
        // not write, it stays — this open fails rather than the text going.
        await get().flushSave(path);
        const stale = get().docs[path];
        if (stale && stale.workflowId !== workflowId && isDirty(stale)) {
          throw new Error(`${path} in the previous vault has unsaved text that could not be written`);
        }
        if (stale && stale.workflowId !== workflowId) get().evict(path);
      }
      const { content, stamp } = await vault().readFileStamped(workflowId, path);
      if (releasing.has(workflowId)) return;
      const parsed = parse(content);
      set((s) => ({
        docs: {
          ...s.docs,
          [path]: {
            workflowId,
            path,
            raw: content,
            body: parsed.body,
            frontmatter: parsed.frontmatter,
            fmRaw: parsed.raw,
            status: "clean",
            baseline: stamp,
            rev: 0,
            savedRev: 0,
            seq: nextSeq++,
          },
        },
      }));
      // The day's baseline for this document. It has to be taken *here* and not
      // only at save time: a writer who opens a 2,410-word chapter and writes
      // four hundred words before the first autosave would otherwise have that
      // first burst swallowed, because the earliest count the day ever saw would
      // already include it.
      void useSessions.getState().note(workflowId, path, countWords(parsed.body));
    })();
    opening.set(path, { workflowId, promise: run });
    try {
      await run;
    } finally {
      if (opening.get(path)?.promise === run) opening.delete(path);
    }
  },

  edit(path, body) {
    const doc = get().docs[path];
    if (!doc) return;
    if (doc.timer) clearTimeout(doc.timer);
    const timer = setTimeout(() => {
      void get().flushSave(path);
    }, SAVE_DEBOUNCE);
    set((s) => ({
      docs: {
        ...s.docs,
        [path]: { ...doc, body, status: "dirty", timer, rev: doc.rev + 1 },
      },
    }));
  },

  async flushSave(path) {
    // One write at a time per file. A second caller waits for the first and
    // then saves again only if there is something newer to save.
    const prior = inflight.get(path);
    if (prior) {
      await prior;
      const after = get().docs[path];
      if (!after || !isDirty(after)) return;
      return get().flushSave(path);
    }

    const doc = get().docs[path];
    if (!doc) return;
    if (doc.timer) clearTimeout(doc.timer);

    const run = performSave(path, doc);
    inflight.set(path, run);
    try {
      await run;
    } finally {
      if (inflight.get(path) === run) inflight.delete(path);
    }

    // Typing carried on while the write was out. Save it now rather than in
    // another 800 ms: the buffer has been showing "dirty" the whole time and
    // the writer expects the disk to catch up.
    const after = get().docs[path];
    if (after && after.seq === doc.seq && isDirty(after) && after.status === "dirty") {
      return get().flushSave(path);
    }
  },

  async flushUnder(prefix) {
    const docs = get().docs;
    await Promise.all(
      pathsUnder(docs, prefix)
        .filter((p) => isDirty(docs[p]) || docs[p].status === "saving")
        .map((p) => get().flushSave(p)),
    );
  },

  async flushAll() {
    const docs = get().docs;
    const paths = Object.keys(docs).filter((p) => isDirty(docs[p]) || docs[p].status === "saving");
    await Promise.all(paths.map((p) => get().flushSave(p)));
    const after = get().docs;
    return { unsaved: Object.keys(after).filter((p) => isDirty(after[p])) };
  },

  async releaseWorkflow(workflowId) {
    releasing.add(workflowId);
    try {
      // A read started before the switch must not publish a buffer afterwards.
      await Promise.allSettled([...opening.values()]
        .filter((entry) => entry.workflowId === workflowId)
        .map((entry) => entry.promise));
      const mine = Object.values(get().docs).filter((d) => d.workflowId === workflowId);
      await Promise.all(mine.filter((d) => isDirty(d) || inflight.has(d.path))
        .map((d) => get().flushSave(d.path)));
      const live = Object.values(get().docs).filter((d) => d.workflowId === workflowId);
      const unsaved = live.filter(isDirty);
      if (unsaved.length) {
        // Do not leave the workflow or evict even its clean buffers on failure.
        throw new Error(`${unsaved.length} document(s) could not be saved. Resolve the conflict or storage error before leaving this workflow.`);
      }
      for (const doc of live) get().evict(doc.path);
    } finally {
      releasing.delete(workflowId);
    }
  },

  remapPath(from, to) {
    if (from === to) return;
    set((s) => {
      const docs = { ...s.docs };
      for (const oldPath of pathsUnder(s.docs, from)) {
        const doc = docs[oldPath];
        if (doc.timer) clearTimeout(doc.timer);
        const newPath = to + oldPath.slice(from.length);
        delete docs[oldPath];
        docs[newPath] = { ...doc, path: newPath, timer: undefined };
      }
      return { docs };
    });
  },

  evict(path) {
    const doc = get().docs[path];
    if (doc?.timer) clearTimeout(doc.timer);
    set((s) => {
      const docs = { ...s.docs };
      delete docs[path];
      return { docs };
    });
  },

  async reconcile(workflowId) {
    // One conflict dialog at a time; the rest wait for the next event.
    if (useConflict.getState().pending) return;

    for (const [path, doc] of Object.entries(get().docs)) {
      if (doc.workflowId !== workflowId || !doc.baseline) continue;
      // A save that is in flight is about to move the baseline itself, and
      // reading disk underneath it would compare the new bytes against the
      // old stamp — a conflict with ourselves.
      if (doc.status === "saving" || inflight.has(path)) continue;

      let read;
      try {
        read = await vault().readFileStamped(workflowId, path);
      } catch {
        // Trashed, renamed, or on a drive that just went away. The tree
        // reload that arrives with this event is what handles that.
        continue;
      }
      // Everything below is judged on the buffer as it is *now*, not as it was
      // when the loop started: a save may have finished during the read and
      // moved the baseline on, or raised a dialog of its own.
      const live = get().docs[path];
      if (!live || live.workflowId !== workflowId || !live.baseline) continue;
      if (live.status === "saving" || inflight.has(path)) continue;
      if (read.stamp.hash === live.baseline.hash) continue;
      if (useConflict.getState().pending) return;

      if (!isDirty(live)) {
        // Clean buffer: nothing of the writer's to lose, so take the new text
        // silently. This is what an MCP client's edit looks like from here.
        const parsed = parse(read.content);
        set((s) => ({
          docs: {
            ...s.docs,
            [path]: {
              ...s.docs[path],
              raw: read.content,
              body: parsed.body,
              frontmatter: parsed.frontmatter,
              fmRaw: parsed.raw,
              baseline: read.stamp,
              status: "clean",
            },
          },
        }));
        continue;
      }

      // Dirty buffer and a file that moved: ask, now, rather than waiting for
      // the next keystroke's save to discover it.
      if (live.timer) clearTimeout(live.timer);
      set((s) => ({
        docs: { ...s.docs, [path]: { ...s.docs[path], timer: undefined, status: "conflict" } },
      }));
      useConflict.getState().raise({
        workflowId,
        path,
        mine: serialize(live),
        theirs: read.content,
        at: Date.now(),
      });
      return;
    }
  },

  async resolveConflict(path, choice) {
    const doc = get().docs[path];
    const pending = useConflict.getState().pending;
    if (!doc || !pending || pending.path !== path || pending.workflowId !== doc.workflowId) return;
    const { workflowId } = doc;
    const mine = pending.mine;
    const theirs = pending.theirs;
    const v = vault();

    /** Put `content` in the buffer and re-baseline it on `stamp`. */
    const load = (content: string, stamp: FileStamp | undefined, status: SaveStatus) => {
      const parsed = parse(content);
      set((s) => {
        const live = s.docs[path];
        if (!live) return s;
        return {
          docs: {
            ...s.docs,
            [path]: {
              ...live,
              raw: content,
              body: parsed.body,
              frontmatter: parsed.frontmatter,
              fmRaw: parsed.raw,
              baseline: stamp,
              status,
              savedRev: live.rev,
              lastSavedAt: Date.now(),
            },
          },
        };
      });
    };

    if (choice === "takeTheirs") {
      // Discards the writer's unsaved text, so it is snapshotted first — and
      // the snapshot has to be on disk before anything is thrown away.
      await takeSnapshotDurable(workflowId, path, "Mine, before taking the disk version", mine);
      const stamped = await v.readFileStamped(workflowId, path);
      load(stamped.content, stamped.stamp, "clean");
      notices.say("Opened the version from disk", "yours is in Versions, as “Mine, before taking the disk version”");
      return;
    }

    if (choice === "saveMineAsCopy") {
      // Nothing is lost here: mine goes to a new file, theirs stays where it
      // is and becomes the buffer. So no snapshot — the copy *is* the record,
      // which is exactly why the buffer is only replaced once the copy exists.
      const { parent, name, kind } = conflictCopyName(path);
      const copy = await writeConflictCopy(workflowId, parent, name, kind, mine);
      if (!copy) {
        set((s) => ({ docs: { ...s.docs, [path]: { ...s.docs[path], status: "conflict" } } }));
        throw new Error("The copy could not be written. Your text is still in the editor; try again, or keep yours.");
      }
      const stamped = await v.readFileStamped(workflowId, path);
      load(stamped.content, stamped.stamp, "clean");
      notices.say("Your version was saved beside it", copy);
      return;
    }

    // keepMine — the writer's text wins and the disk version is overwritten,
    // so *that* is what gets snapshotted, durably, before the overwrite.
    await takeSnapshotDurable(workflowId, path, "Theirs, before keeping mine", theirs);
    // No baseline: this is the deliberate force-write. The buffer picks up the
    // stamp of what it just wrote, so the next ordinary save is guarded again.
    const result = await v.writeFile(workflowId, path, mine, null);
    recordAutoVersion(workflowId, path, mine);
    load(mine, result.status === "written" ? result.stamp : undefined, "clean");
    notices.say("Kept your version", "theirs is in Versions, as “Theirs, before keeping mine”");
  },
}));

/**
 * One write of one buffer, as it stood when the call started.
 *
 * On completion it acknowledges only `snapshot.rev`. If the writer typed while
 * the write was out, the buffer stays "dirty" (with its baseline moved on to
 * what is now on disk) and `flushSave` saves again straight away. If the
 * buffer was evicted, re-keyed or replaced meanwhile, the completion touches
 * nothing (AW-004).
 */
async function performSave(path: string, snapshot: OpenDoc): Promise<void> {
  const set = useEditor.setState;
  const get = useEditor.getState;
  const { workflowId, rev, seq } = snapshot;

  set((s) => {
    const live = s.docs[path];
    if (!live || live.seq !== seq) return s;
    return { docs: { ...s.docs, [path]: { ...live, status: "saving", timer: undefined } } };
  });

  /** The buffer this write belongs to, if it is still the one at `path`. */
  const owner = () => {
    const live = get().docs[path];
    return live && live.seq === seq && live.workflowId === workflowId ? live : undefined;
  };

  try {
    const next = serialize(snapshot);
    // The baseline is what makes this a *guarded* save. Without one — a
    // buffer opened before this shipped, or one whose baseline was cleared
    // by a "Keep mine" — the write behaves exactly as it always did.
    const result = await vault().writeFile(workflowId, path, next, snapshot.baseline);

    const live = owner();
    if (!live) return;

    if (result.status === "conflict") {
      // Nothing was written. The buffer keeps every character the writer
      // typed; the dialog decides what happens to it.
      set((s) => ({ docs: { ...s.docs, [path]: { ...s.docs[path], status: "conflict" } } }));
      useConflict.getState().raise({
        workflowId,
        path,
        mine: serialize(live),
        theirs: result.theirs,
        at: Date.now(),
      });
      return;
    }

    // Version trail: every save records an auto version (coalesced within
    // 5 minutes) — the web mirror of the desktop SnapshotStore cadence.
    recordAutoVersion(workflowId, path, next);
    // Session trail: where this document's word count stands now, so the
    // Today panel can subtract it from where the day started. The *body*,
    // counted the way the footer counts it — a status chip changing must not
    // read as words written. This is the debounced save, not a keystroke.
    void useSessions.getState().note(workflowId, path, countWords(snapshot.body));

    const upToDate = live.rev === rev;
    set((s) => {
      const d = s.docs[path];
      if (!d || d.seq !== seq) return s;
      return {
        docs: {
          ...s.docs,
          [path]: {
            ...d,
            raw: next,
            baseline: result.stamp,
            savedRev: rev,
            status: upToDate ? "saved" : "dirty",
            lastSavedAt: Date.now(),
          },
        },
      };
    });
    if (!upToDate) return;

    // Fade to "clean" after a moment so the UI doesn't shout "saved" forever.
    setTimeout(() => {
      const d = get().docs[path];
      if (d && d.seq === seq && d.status === "saved" && !isDirty(d)) {
        set((s) => ({ docs: { ...s.docs, [path]: { ...d, status: "clean" } } }));
      }
    }, 1200);
  } catch (e) {
    console.error("save failed:", e);
    const live = owner();
    if (!live) return;
    set((s) => ({ docs: { ...s.docs, [path]: { ...s.docs[path], status: "error" } } }));
  }
}

/**
 * Make the `.conflict` copy through the vault store, so the sidebar's tree
 * gains the row the same way it would for any other new file.
 *
 * Imported lazily: `vaultStore` imports this module, and a static import back
 * would be a cycle. Resolves to the copy's path, or null if it could not be
 * written — in which case the caller must leave the buffer alone.
 */
async function writeConflictCopy(
  workflowId: string,
  parent: string,
  name: string,
  kind: "markdown" | "fountain",
  content: string,
): Promise<string | null> {
  try {
    const { useVault } = await import("@/state/vaultStore");
    const store = useVault.getState();
    if (store.current?.id === workflowId) {
      return store.createFile(parent, name, kind, { content, open: false });
    }
    // A workflow that is no longer open still gets its copy, just without the
    // tree patch — there is no tree to patch.
    const report = await vault().createFile(workflowId, parent, name, kind);
    await vault().writeFile(workflowId, report.path, content, null);
    return report.path;
  } catch (e) {
    console.error("could not save the conflict copy:", e);
    return null;
  }
}
