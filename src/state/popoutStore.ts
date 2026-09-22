import { create } from "zustand";
import { detectPlatform, isTauriShell } from "@/lib/platform";
import { useNotices } from "@/state/noticeStore";
import { useEditor } from "@/state/editorStore";

/**
 * Popped-out documents (⌃⌘O). A document detaches into its own window and a
 * ghost placeholder holds its slot in the host — Swift's design, SWIFT-AUDIT
 * §2.6.
 *
 * **In the real shell this was permission-blocked until 2026-08-31.**
 * `new WebviewWindow(...)` is `plugin:webview|create_webview_window`, which
 * Tauri 2 refuses unless a capability names it; nothing did, so ⌃⌘O flipped
 * the ghost on and then quietly failed (NOTES §15d). Two things fixed it, and
 * both matter:
 *
 * 1. `capabilities/default.json` grants `core:webview:allow-create-webview-window`.
 * 2. That file's `windows` list covers `aquarius-*` as well as `main`. A
 *    capability applies to the windows it names, so without the glob the
 *    popout would open and then be a window with no permissions at all — no
 *    event listener, no `data-tauri-drag-region`, no reattach button that
 *    works. The labels below are what the glob has to match; change one and
 *    change the other.
 *
 * The ghost also no longer lies. `popped` flips only once the window is
 * actually up, so a refusal leaves the host exactly as it was and says so.
 *
 * **Identity and lifecycle (stage 3, 2026-09-22).** A popout is keyed by
 * workflow *and* path, and is told both in its URL — it never guesses the vault
 * from `aq.lastWorkflow`, which the main window may have moved on from. The
 * host's buffer is saved before the window opens, the popout owns the document
 * while it is out, and it leaves only through its own close barrier (see
 * `usePopoutCloseBarrier`): save, or stay open and say why. Reattach, the
 * popout's own close button and the main window closing all go through that
 * barrier; the host learns the window is gone from `tauri://destroyed` and only
 * then re-reads the file, because the popout's saves never reach it as watcher
 * events (the backend suppresses the app's own writes, whichever window made
 * them).
 */

interface NativePopout {
  label: string;
  close: () => Promise<void>;
  /** Resolves once Tauri reports the window destroyed. */
  gone: Promise<void>;
}

interface PopoutState {
  /** Keys (`popoutKey`) of documents popped out into detached windows. */
  popped: Set<string>;
  /** Browser preview: key -> the `window.open` handle. */
  windows: Map<string, Window>;
  /** Real shell: key -> the WebviewWindow, so reattach can ask it to close. */
  native: Map<string, NativePopout>;

  popOut: (workflowId: string, path: string) => Promise<void>;
  /**
   * Ask the popout to come home. In the real shell this only *requests* the
   * close: the popout saves first and may refuse, in which case it stays open
   * and so does the ghost.
   */
  reattach: (workflowId: string, path: string) => void;
  isPopped: (workflowId: string, path: string) => boolean;
  /**
   * Close every popout through its own barrier and wait for the outcome.
   * Resolves to the paths still open — the ones that refused because their
   * text could not be saved. The main window's close barrier runs this first.
   */
  closeAll: () => Promise<string[]>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __aquariusPopout?: string | null;
  }
}

/** The identity of one popped-out document: the vault it belongs to, and its path there. */
export function popoutKey(workflowId: string, path: string): string {
  return `${workflowId}\u0000${path}`;
}

/** 32-bit FNV-1a, hex. Only used to make window labels unique. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * The window label, and the shape `capabilities/default.json` globs on.
 *
 * Labels may only contain alphanumerics, `-`, `/`, `:` and `_`, so the path is
 * flattened for readability and a hash of workflow + path makes it unique:
 * `a b.md` and `a-b.md`, or the same chapter in two vaults, no longer collide.
 */
export function popoutLabel(workflowId: string, path: string): string {
  const slug = path.replace(/[^A-Za-z0-9]/g, "-").slice(0, 40);
  return `aquarius-${slug}-${fnv1a(popoutKey(workflowId, path))}`;
}

/** The URL a popout boots from. Both halves of its identity travel in it. */
export function popoutUrl(workflowId: string, path: string): string {
  return `/?popout=${encodeURIComponent(path)}&workflow=${encodeURIComponent(workflowId)}`;
}

/** How long the host waits for a popout to answer a close before giving up on it. */
const CLOSE_WAIT_MS = 15_000;

export const usePopout = create<PopoutState>((set, get) => ({
  popped: new Set<string>(),
  windows: new Map<string, Window>(),
  native: new Map<string, NativePopout>(),

  async popOut(workflowId, path) {
    const key = popoutKey(workflowId, path);
    if (get().popped.has(key)) return;

    // The popout reads the file from disk, so the host's unsaved text has to
    // be there first — otherwise the detached window opens on an older
    // version and its first save overwrites what the writer just typed.
    const editor = useEditor.getState();
    const doc = editor.docs[path];
    if (doc && doc.workflowId === workflowId) {
      await editor.flushSave(path);
      const after = useEditor.getState().docs[path];
      if (after && after.workflowId === workflowId && after.rev !== after.savedRev) {
        useNotices.getState().fail(
          "Could not pop this document out",
          "it has text that has not been saved yet — resolve the conflict or storage error first",
        );
        return;
      }
    }

    const mark = () => {
      const next = new Set(get().popped);
      next.add(key);
      set({ popped: next });
    };
    const unmark = () => {
      get().native.delete(key);
      get().windows.delete(key);
      const next = new Set(get().popped);
      next.delete(key);
      set({ popped: next });
    };

    if (isTauriShell()) {
      // Only marked once the window exists — see the note above.
      try {
        const w = await openTauriWindow(workflowId, path);
        get().native.set(key, w);
        mark();
        // However the window goes — reattach, its own close button, the main
        // window closing — the host finds out here, and only here does it
        // take the document back: re-read from disk, since every save the
        // popout made was suppressed as the app's own write.
        void w.gone.then(() => {
          unmark();
          void hostTakesBack(workflowId);
        });
      } catch (e) {
        useNotices.getState().fail("Could not pop this document out", e);
      }
      return;
    }

    const url = `${location.origin}${popoutUrl(workflowId, path)}`;
    const w = window.open(url, popoutLabel(workflowId, path), "width=720,height=820,menubar=no,toolbar=no");
    if (!w) {
      useNotices.getState().fail("The browser blocked the popout window");
      return;
    }
    get().windows.set(key, w);
    w.addEventListener("beforeunload", () => {
      // Auto-reattach when the user closes the popout window manually.
      unmark();
      void hostTakesBack(workflowId);
    });
    mark();
  },

  reattach(workflowId, path) {
    const key = popoutKey(workflowId, path);
    const w = get().windows.get(key);
    if (w) {
      // Browser preview: the popout's `beforeunload` does the bookkeeping.
      try { w.close(); } catch { /* no-op */ }
      return;
    }
    const native = get().native.get(key);
    if (!native) {
      // Nothing to close — a stale ghost. Clear it.
      const next = new Set(get().popped);
      next.delete(key);
      set({ popped: next });
      return;
    }
    // `close()` raises the popout's close request, which runs its barrier.
    // `core:window:allow-close` covers it; nothing new was granted.
    void native.close().catch(() => { /* already gone */ });
  },

  isPopped(workflowId, path) {
    return get().popped.has(popoutKey(workflowId, path));
  },

  async closeAll() {
    const open = [...get().native.entries()];
    for (const w of get().windows.values()) {
      try { w.close(); } catch { /* no-op */ }
    }
    const outcomes = await Promise.all(open.map(async ([key, w]) => {
      await w.close().catch(() => { /* already gone */ });
      const closed = await Promise.race([
        w.gone.then(() => true),
        refusal(w.label).then(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(false), CLOSE_WAIT_MS)),
      ]);
      return closed ? null : key.slice(key.indexOf("\u0000") + 1);
    }));
    return outcomes.filter((p): p is string => p !== null);
  },
}));

/**
 * The popout is gone, so its document is the host's again. If that vault is
 * still the one open here, check every buffer against the disk: the host's
 * copy of the popped document is clean (it was saved before popping out), so
 * it quietly takes whatever the popout wrote.
 */
async function hostTakesBack(workflowId: string) {
  const { useVault } = await import("@/state/vaultStore");
  if (useVault.getState().current?.id !== workflowId) return;
  await useEditor.getState().reconcile(workflowId);
}

/** Event a popout sends the host when its close barrier refused to let it go. */
export const POPOUT_REFUSED_EVENT = "popout://close-refused";

/** Resolves when the popout with `label` reports that it refused to close. */
async function refusal(label: string): Promise<void> {
  const { listen } = await import("@tauri-apps/api/event");
  return new Promise((resolve) => {
    let off: (() => void) | null = null;
    void listen<{ label: string }>(POPOUT_REFUSED_EVENT, (e) => {
      if (e.payload?.label !== label) return;
      off?.();
      resolve();
    }).then((unlisten) => { off = unlisten; });
  });
}

/**
 * Open the detached window, and resolve only when Tauri says it is up.
 *
 * The chrome matches the platform's main window rather than being hardcoded:
 * macOS gets native decorations and an opaque window (NOTES §6, §15c), Linux
 * draws its own. `dragDropEnabled: false` is mandatory on both — with Tauri's
 * native file-drop handler on, WKWebView eats `dragover`/`drop` before the
 * page sees them and every HTML5 drag inside the popout goes dead (NOTES §18a).
 */
async function openTauriWindow(workflowId: string, path: string): Promise<NativePopout> {
  // Dynamic import keeps the browser bundle from pulling in Tauri APIs.
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const mac = detectPlatform() === "macos";
  const label = popoutLabel(workflowId, path);
  const w = new WebviewWindow(label, {
    url: popoutUrl(workflowId, path),
    title: path,
    width: 800,
    height: 640,
    decorations: mac,
    transparent: !mac,
    dragDropEnabled: false,
  });

  // Subscribed before `created` can arrive, so a window that dies quickly is
  // still reported.
  const gone = new Promise<void>((resolve) => {
    void w.once("tauri://destroyed", () => resolve());
  });

  // `tauri://created` or `tauri://error`, whichever arrives. A refusal — a
  // missing permission, a label already taken — comes back on the second one,
  // and it is the case this whole function exists to stop swallowing.
  return new Promise((resolve, reject) => {
    let settled = false;
    const offs: Array<() => void> = [];
    const settle = (act: () => void) => {
      if (settled) return;
      settled = true;
      for (const off of offs) off();
      act();
    };
    void w
      .once("tauri://created", () =>
        settle(() => resolve({ label, close: () => w.close(), gone })))
      .then((off) => offs.push(off));
    void w
      .once("tauri://error", (e) =>
        settle(() => reject(new Error(String(e.payload ?? "the window was refused")))))
      .then((off) => offs.push(off));
  });
}
