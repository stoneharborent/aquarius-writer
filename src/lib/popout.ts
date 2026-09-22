import { isTauriShell } from "@/lib/platform";

/** True when the current window was opened as a popout. */
export function getPopoutPath(): string | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  return params.get("popout");
}

export function isPopoutWindow(): boolean {
  return getPopoutPath() !== null;
}

/**
 * The workflow a popout belongs to, from its URL. The host passes it
 * explicitly; a popout never falls back to "whatever was opened last".
 */
export function getPopoutWorkflowId(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("workflow");
}

/**
 * Leave this window through its close barrier. In the real shell DOM
 * `window.close()` is not a reliable way out of a Tauri-created webview, and
 * even where it works it skips the barrier; `close()` on the Tauri window
 * raises the close request the barrier in `App.tsx` answers.
 */
export async function closeThisWindow(): Promise<void> {
  if (!isTauriShell()) {
    window.close();
    return;
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().close();
}
