import { useEffect } from "react";
import { useVault } from "@/state/vaultStore";
import { useEditor } from "@/state/editorStore";
import { ProseEditor } from "@/components/editors/prose/ProseEditor";
import { NoteEditor } from "@/components/editors/note/NoteEditor";
import { ScreenplayEditor } from "@/components/editors/screenplay/ScreenplayEditor";
import { TitlePage } from "@/components/editors/screenplay/TitlePage";
import { ImageViewer } from "@/components/viewers/ImageViewer";
import { PdfViewer } from "@/components/viewers/PdfViewer";
import { splitTitlePage } from "@/lib/fountain";
import { closeThisWindow } from "@/lib/popout";
import "./PopoutWindow.css";

interface PopoutWindowProps {
  path: string;
  /** The vault this document belongs to, as the host passed it. */
  workflowId: string | null;
}

export function PopoutWindow({ path, workflowId }: PopoutWindowProps) {
  const current = useVault((s) => s.current);
  const error = useVault((s) => s.error);
  const openWorkflow = useVault((s) => s.openWorkflow);
  // One document per popout window — select it, rather than waking this whole
  // window's tree on every keystroke in every buffer the store holds.
  const doc = useEditor((s) => s.docs[path]);
  const open = useEditor((s) => s.open);
  const edit = useEditor((s) => s.edit);

  // A popout window boots with an empty store and opens exactly the vault the
  // host named in its URL. It used to `bootstrap()` — the last workflow, else
  // the index — which opens the same path in a *different* vault whenever the
  // main window had moved on (stage 3). `remember: false`: a popout must not
  // change which vault the next launch returns to.
  useEffect(() => {
    if (workflowId && current?.id !== workflowId) {
      void openWorkflow(workflowId, { quiet: true, remember: false });
    }
  }, [workflowId, current, openWorkflow]);

  const mine = current && current.id === workflowId ? current : null;
  useEffect(() => {
    if (mine) void open(mine.id, path);
  }, [mine, path, open]);

  return (
    <div className="popout">
      <header className="popout-bar" data-tauri-drag-region>
        <span className="popout-title">{path}</span>
        <button
          className="popout-reattach"
          onClick={() => void closeThisWindow()}
          title="Reattach to host (⌃⌘O)"
        >reattach</button>
      </header>

      <main className="popout-body">
        {!workflowId ? (
          <div className="popout-loading">This window was opened without a vault. Close it and pop the document out again.</div>
        ) : !mine && error ? (
          <div className="popout-loading">Could not open this document’s vault: {error}</div>
        ) : !doc || !mine || doc.workflowId !== mine.id ? (
          <div className="popout-loading">Loading…</div>
        ) : path.endsWith(".fountain") ? (
          <FountainPopout path={path} body={doc.body} onChange={(v) => edit(path, v)} />
        ) : path.endsWith(".md") ? (
          /^Drafts\//.test(path)
            ? <ProseEditor value={doc.body} onChange={(v) => edit(path, v)} />
            : <NoteEditor value={doc.body} onChange={(v) => edit(path, v)} />
        ) : /\.(jpe?g|png|gif|webp|svg|bmp)$/i.test(path) ? (
          <ImageViewer workflowId={mine.id} path={path} />
        ) : /\.pdf$/i.test(path) ? (
          <PdfViewer workflowId={mine.id} path={path} />
        ) : (
          <div className="popout-loading">Unsupported file type.</div>
        )}
      </main>
    </div>
  );
}

function FountainPopout({ body, onChange }: { path: string; body: string; onChange: (v: string) => void }) {
  const split = splitTitlePage(body);
  const titleBlockText = body.slice(0, body.length - split.body.length);
  return (
    <>
      {Object.keys(split.titlePage).length > 0 && <TitlePage tp={split.titlePage} />}
      <ScreenplayEditor
        value={split.body}
        onChange={(v) => onChange(titleBlockText + v)}
      />
    </>
  );
}
