import { useEffect, useMemo } from "react";
import { VaultWindow } from "@/components/window/VaultWindow";
import { MainWindow } from "@/components/main/MainWindow";
import { SelectWorkflow } from "@/components/workflows/SelectWorkflow";
import { OverlayRoot } from "@/components/overlays/OverlayRoot";
import { ConflictDialog } from "@/components/safety/ConflictDialog";
import { ConfirmDialog } from "@/components/safety/ConfirmDialog";
import { Notices } from "@/components/notices/Notices";
import { useVault } from "@/state/vaultStore";
import { useUpdates } from "@/state/updateStore";
import { useOverlay } from "@/state/overlayStore";
import { POPOUT_REFUSED_EVENT, usePopout } from "@/state/popoutStore";
import { useShell } from "@/state/shellStore";
import { useGlobalShortcuts, type Shortcut, mod } from "@/lib/shortcuts";
import { stepEditorZoom } from "@/lib/markdown/editor-zoom";
import { closeThisWindow, getPopoutPath, getPopoutWorkflowId } from "@/lib/popout";
import { isTauriShell } from "@/lib/platform";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emit } from "@tauri-apps/api/event";
import { useEditor } from "@/state/editorStore";
import { notices } from "@/state/noticeStore";
import { PopoutWindow } from "@/components/popout/PopoutWindow";

export default function App() {
  // One selector per field. `useVault()` with no selector re-rendered App —
  // and the whole window under it — on every vault change, including ones it
  // does not paint. App paints exactly two things: the workflow's title and
  // whether boot has finished.
  const current = useVault((s) => s.current);
  const booted = useVault((s) => s.booted);
  const setView = useVault((s) => s.setView);
  const bootstrap = useVault((s) => s.bootstrap);
  // Read imperatively rather than subscribing: App has no reason to re-render
  // on every pixel of a splitter drag, on every overlay that opens, or on
  // every pop-out — these handlers only ever *write*.
  const shell = useShell.getState;
  const overlay = useOverlay.getState;
  const popout = usePopout.getState;
  const vault = useVault.getState;
  const startUpdates = useUpdates((s) => s.start);
  const popoutPath = getPopoutPath();

  const shortcuts = useMemo<Shortcut[]>(() => [
    { id: "palette", combo: "⌘P", group: "navigation", label: "Command palette",
      match: (e) => mod(e) && e.key.toLowerCase() === "p" && !e.shiftKey,
      run: () => overlay().toggle("palette") },
    { id: "compile", combo: "⌘E", group: "system", label: "Compile / Export",
      match: (e) => mod(e) && e.key.toLowerCase() === "e",
      run: () => overlay().open("compile") },
    { id: "today", combo: "⌘T", group: "navigation", label: "Today",
      match: (e) => mod(e) && e.key.toLowerCase() === "t" && !e.shiftKey,
      run: () => overlay().open("today") },
    { id: "graph", combo: "⌘G", group: "view", label: "Graph",
      match: (e) => mod(e) && e.key.toLowerCase() === "g" && !e.shiftKey,
      run: () => overlay().open("graph") },
    { id: "settings", combo: "⌘,", group: "system", label: "Settings",
      match: (e) => mod(e) && e.key === ",",
      run: () => overlay().open("settings") },
    { id: "cheats", combo: "⌘?", group: "system", label: "Cheat sheet",
      match: (e) => (e.metaKey || e.ctrlKey || e.shiftKey) && e.key === "?",
      run: () => overlay().open("cheatsheet") },
    { id: "find", combo: "⇧⌘F", group: "navigation", label: "Find in workflow",
      match: (e) => mod(e) && e.shiftKey && e.key.toLowerCase() === "f",
      run: () => overlay().open("find") },
    { id: "search", combo: "⌘K", group: "navigation", label: "Focus the search capsule",
      match: (e) => mod(e) && e.key.toLowerCase() === "k",
      run: () => {
        // A collapsed sidebar makes the filter invisible, so ⌘K opens it.
        shell().setSidebarCollapsed(false);
        shell().focusSearch();
      } },
    { id: "sidebar", combo: "⌘\\", group: "view", label: "Show / hide the file sidebar",
      match: (e) => mod(e) && !e.altKey && e.key === "\\",
      run: () => shell().toggleSidebar() },
    /* The terminal gets its own key rather than only a place in the ⌘⌥\ cycle:
       it is the one right-pane tab a writer reaches for mid-thought, and
       cycling past Comments and Versions to get there is three presses. ⌘⇧J is
       free in this app (nothing else binds J at all) and is the shortcut the
       writer already has for a terminal drawer in VS Code. */
    { id: "terminal", combo: "⇧⌘J", group: "view", label: "Terminal",
      match: (e) => mod(e) && e.shiftKey && e.key.toLowerCase() === "j",
      run: () => shell().toggleRightTab("terminal") },
    { id: "rightpane", combo: "⌘⌥\\", group: "view", label: "Cycle the right pane",
      match: (e) => mod(e) && e.altKey && (e.key === "\\" || e.code === "Backslash"),
      run: () => shell().cycleRight() },
    { id: "view-editor", combo: "⌘1", group: "view", label: "Editor",
      match: (e) => mod(e) && e.key === "1", run: () => setView("editor") },
    { id: "view-outline", combo: "⌘2", group: "view", label: "Outline",
      match: (e) => mod(e) && e.key === "2", run: () => setView("outline") },
    { id: "view-corkboard", combo: "⌘3", group: "view", label: "Corkboard",
      match: (e) => mod(e) && e.key === "3", run: () => setView("corkboard") },
    /* Per-document zoom (PARITY row 14). `useGlobalShortcuts` calls
       `preventDefault()` on every match, which is what keeps the WEBVIEW from
       zooming instead — ⌘+ and ⌘− are its own default bindings, and once the
       whole page scales, the editor is no longer the whole-pixel surface
       NOTES §1a requires it to be. Matching goes through both `key` and `code`
       because ⌘+ is an unshifted `=` on a US layout, a shifted `+` on others,
       and a numpad key on a third. */
    { id: "zoom-in", combo: "⌘+", group: "view", label: "Zoom this document in",
      match: (e) => mod(e) && !e.altKey &&
        (e.key === "+" || e.key === "=" || e.code === "NumpadAdd"),
      run: () => { stepEditorZoom(1); } },
    { id: "zoom-out", combo: "⌘−", group: "view", label: "Zoom this document out",
      match: (e) => mod(e) && !e.altKey &&
        (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract"),
      run: () => { stepEditorZoom(-1); } },
    { id: "zoom-reset", combo: "⌘0", group: "view", label: "Reset this document's zoom",
      match: (e) => mod(e) && !e.altKey && (e.key === "0" || e.code === "Numpad0"),
      run: () => { stepEditorZoom(0); } },
    { id: "popout", combo: "⌃⌘O", group: "navigation", label: "Pop out / reattach",
      match: (e) => mod(e) && e.ctrlKey && e.key.toLowerCase() === "o",
      run: () => {
        if (popoutPath) {
          void closeThisWindow();
          return;
        }
        const { selectedPath, current: open } = vault();
        if (selectedPath && open) {
          if (popout().isPopped(open.id, selectedPath)) popout().reattach(open.id, selectedPath);
          else void popout().popOut(open.id, selectedPath);
        }
      } },
  ], [overlay, setView, popout, popoutPath, shell, vault]);

  useGlobalShortcuts(shortcuts);

  // The close barrier (AW-006), for the main window and for every popout.
  // Closing a window — our own button, the window manager's, reattach, or a
  // quit (the shell turns ⌘Q into a close request on the main window, see
  // `lib.rs`) — arrives here as a close request. Nothing is destroyed until
  // every unsaved buffer in it has been written; if one cannot be, the window
  // stays and says so. The main window first closes its popouts through
  // *their* barriers, and stays if any of them refuses. `window.close()`
  // raises this event; only `destroy()` bypasses it, and only this handler
  // calls that.
  useEffect(() => {
    if (!isTauriShell()) return;
    const win = getCurrentWindow();
    let closing = false;
    const refuse = (what: string, why: unknown) => {
      notices.fail(what, why);
      // The host is waiting to hear whether this popout went.
      if (popoutPath) void emit(POPOUT_REFUSED_EVENT, { label: win.label }).catch(() => {});
    };
    const off = win.onCloseRequested(async (event) => {
      event.preventDefault();
      if (closing) return;
      closing = true;
      try {
        if (!popoutPath) {
          const stillOpen = await usePopout.getState().closeAll();
          if (stillOpen.length > 0) {
            refuse(
              stillOpen.length === 1
                ? `${stillOpen[0]} is still open in its own window`
                : `${stillOpen.length} popped-out documents are still open`,
              "their text could not be saved — resolve it in that window, then close again",
            );
            return;
          }
        }
        const { unsaved } = await useEditor.getState().flushAll();
        if (unsaved.length > 0) {
          refuse(
            unsaved.length === 1
              ? `${unsaved[0]} has not been saved`
              : `${unsaved.length} documents have not been saved`,
            "the window stays open until they are — resolve the conflict or fix the storage error, then close again",
          );
          return;
        }
        await win.destroy();
      } catch (e) {
        refuse("Could not save before closing", e);
      } finally {
        closing = false;
      }
    });
    return () => {
      void off.then((unlisten) => unlisten());
    };
  }, [popoutPath]);

  // Launch straight into the last workflow instead of the welcome screen.
  useEffect(() => {
    if (!popoutPath) void bootstrap();
  }, [bootstrap, popoutPath]);

  // One quiet look for a newer version, on AquariusOS only. It says nothing
  // unless it finds something, and nothing at all if it cannot reach GitHub.
  useEffect(() => {
    if (!popoutPath) void startUpdates();
  }, [startUpdates, popoutPath]);

  // Popout child window: no main chrome, just the document — plus the dialogs
  // and notices, so a conflict or a refused close in a popout is visible there.
  // After every hook, so both kinds of window call the same hooks in order.
  if (popoutPath) {
    return (
      <>
        <PopoutWindow path={popoutPath} workflowId={getPopoutWorkflowId()} />
        <ConflictDialog />
        <ConfirmDialog />
        <Notices />
      </>
    );
  }

  // No theme adoption on open. The theme is global — Swift keeps one value in
  // UserDefaults and has no per-workflow look at all (SWIFT-AUDIT §4) — so
  // opening a workflow no longer changes how the app looks. PARITY row 21;
  // `settings.theme` / `settings.accent` still round-trip on disk, unread.

  // No status bar. Swift has none (SWIFT-AUDIT §1.3) and everything that used
  // to live in the port's went somewhere it reads better: the version number
  // is in Settings → About, "← workflows" is the sidebar's footer chip ("All
  // workflows"), the palette / graph / today / settings buttons are the
  // sidebar's bottom rail, and the theme and accent dropdowns were always a
  // duplicate of Settings → Appearance.
  return (
    <VaultWindow title="Aquarius" subtitle={current?.title}>
      {current ? <MainWindow /> : booted ? <SelectWorkflow /> : null}
      <OverlayRoot />
      <ConflictDialog />
      <ConfirmDialog />
      <Notices />
    </VaultWindow>
  );
}
