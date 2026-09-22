//! Process-wide state: the registry, live watchers, and the self-write ledger.

use crate::fs_ops::watcher::{SelfWrites, WorkflowWatch};
use crate::vault::registry::Registry;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};

/// A workflow's watcher and the windows (by label) subscribed to it. The watch
/// stops when the last of them lets go — a popout closing must not silence the
/// main window's watcher for the same vault (stage 3).
pub struct SharedWatch {
    /// Held for its `Drop`, which stops the watch.
    #[allow(dead_code)]
    pub watch: WorkflowWatch,
    pub windows: HashSet<String>,
}

pub struct AppState {
    /// Where `workflows.json` lives (the app config dir).
    pub config_dir: PathBuf,
    pub registry: Mutex<Registry>,
    /// One watcher per open workflow, keyed by workflow id, shared by every
    /// window that has that workflow open.
    pub watches: Mutex<HashMap<String, SharedWatch>>,
    /// Paths the app has just written — see `fs_ops::watcher`.
    pub self_writes: Arc<SelfWrites>,
    /// Workflows whose folder the asset protocol has accepted.
    asset_scoped: Mutex<HashSet<String>>,
    /// Workflows the asset protocol refused; those fall back to data URLs.
    asset_refused: Mutex<HashSet<String>>,
    /// Set when `AQ_DEV_VAULT` opened a folder at startup.
    pub dev_workflow_id: Mutex<Option<String>>,
}

impl AppState {
    pub fn new(config_dir: PathBuf, registry: Registry) -> Self {
        Self {
            config_dir,
            registry: Mutex::new(registry),
            watches: Mutex::new(HashMap::new()),
            self_writes: Arc::new(SelfWrites::default()),
            asset_scoped: Mutex::new(HashSet::new()),
            asset_refused: Mutex::new(HashSet::new()),
            dev_workflow_id: Mutex::new(None),
        }
    }

    /// `window` no longer wants `workflow_id` watched. Returns true when that
    /// was the last subscriber and the watch stopped.
    pub fn unwatch(&self, workflow_id: &str, window: &str) -> bool {
        let mut watches = self.watches.lock().unwrap();
        let Some(entry) = watches.get_mut(workflow_id) else { return false };
        entry.windows.remove(window);
        if entry.windows.is_empty() {
            watches.remove(workflow_id);
            return true;
        }
        false
    }

    /// A window went away: drop every subscription it held.
    pub fn unwatch_window(&self, window: &str) {
        let mut watches = self.watches.lock().unwrap();
        for entry in watches.values_mut() {
            entry.windows.remove(window);
        }
        watches.retain(|_, entry| !entry.windows.is_empty());
    }

    pub fn note_self_write(&self, path: &Path) {
        self.self_writes.record(path);
    }

    /// Where a workflow's folder is on this machine.
    ///
    /// The single place either door — the renderer's commands or the MCP
    /// server's tools — turns a workflow id into a path, so both get the same
    /// answer and the same error when a vault has been moved or unplugged.
    pub fn root_for(&self, workflow_id: &str) -> Result<PathBuf, String> {
        let reg = self.registry.lock().unwrap();
        let entry = reg
            .find(workflow_id)
            .ok_or_else(|| format!("unknown workflow: {workflow_id}"))?;
        let path = PathBuf::from(&entry.path);
        if !path.is_dir() {
            return Err(format!("workflow folder is not available: {}", entry.path));
        }
        Ok(path)
    }

    /// Let the asset protocol serve files from this workflow's folder.
    ///
    /// The scope has to be granted at runtime because the folder is whatever
    /// the writer picked — there is no static path to put in the config.
    /// Returns whether the asset protocol may be used; `false` means the
    /// caller should fall back to a data URL.
    pub fn grant_asset_access(&self, app: &AppHandle, workflow_id: &str, root: &Path) -> bool {
        if self.asset_scoped.lock().unwrap().contains(workflow_id) {
            return true;
        }
        if self.asset_refused.lock().unwrap().contains(workflow_id) {
            return false;
        }
        match app.asset_protocol_scope().allow_directory(root, true) {
            Ok(()) => {
                self.asset_scoped.lock().unwrap().insert(workflow_id.to_string());
                true
            }
            Err(e) => {
                eprintln!(
                    "asset protocol refused {} ({e}); falling back to data URLs for this workflow",
                    root.display()
                );
                self.asset_refused.lock().unwrap().insert(workflow_id.to_string());
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;

    fn watching(state: &AppState, root: &Path, id: &str, windows: &[&str]) {
        let watch = WorkflowWatch::start(root, state.self_writes.clone(), || {}).unwrap();
        let windows = windows.iter().map(|w| w.to_string()).collect();
        state.watches.lock().unwrap().insert(id.into(), SharedWatch { watch, windows });
    }

    #[test]
    fn a_popout_letting_go_keeps_the_main_windows_watch() {
        let t = TempDir::new("state");
        let state = AppState::new(t.path().to_path_buf(), Registry::default());
        watching(&state, t.path(), "A", &["main", "aquarius-x"]);
        assert!(!state.unwatch("A", "aquarius-x"));
        assert!(state.watches.lock().unwrap().contains_key("A"));
        assert!(state.unwatch("A", "main"));
        assert!(!state.watches.lock().unwrap().contains_key("A"));
    }

    #[test]
    fn a_destroyed_window_drops_only_its_own_subscriptions() {
        let t = TempDir::new("state");
        let state = AppState::new(t.path().to_path_buf(), Registry::default());
        watching(&state, t.path(), "A", &["main", "aquarius-x"]);
        watching(&state, t.path(), "B", &["aquarius-x"]);
        state.unwatch_window("aquarius-x");
        let watches = state.watches.lock().unwrap();
        assert!(watches.contains_key("A"));
        assert!(!watches.contains_key("B"));
    }
}
