// Executes store source with controlled I/O. No real vault or native app is used.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const root = path.resolve(__dirname, '..');
function source(file) {
  return stripTypeScriptTypes(fs.readFileSync(path.join(root, 'src', file), 'utf8'))
    .replace(/^import .*?;\n/gms, '').replace(/export /g, '');
}
const { createStore: create } = require('zustand/vanilla');
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function workflow(id) {
  return { workflow: { id, title: id, manuscripts: [], drafts: [] }, tree: { name: id, path: '', kind: 'folder', children: [] } };
}
function harness() {
  const writes = [], failures = [], snapshots = [];
  let pending = null, snapshotError = null;
  const timers = new Map();
  let timerID = 0;
  const storage = new Map();
  const backend = {
    readFileStamped: async (wf) => ({ content: `${wf} original`, stamp: { hash: wf } }),
    writeFile: async (wf, path, content) => {
      writes.push({ wf, path, content });
      return { status: 'written', stamp: { hash: content } };
    },
    loadWorkflow: async (id) => workflow(id),
    watch: () => () => {},
    createFile: async () => { throw new Error('copy denied'); },
  };
  const context = {
    create, vault: () => backend, recordAutoVersion: () => {},
    takeSnapshotDurable: async (...args) => { if (snapshotError) throw snapshotError; snapshots.push(args); },
    countWords: () => 0, DEFAULT_GOAL: 500,
    useConflict: { getState: () => ({ pending, raise: (value) => { pending = value; } }) },
    notices: { say: () => {}, fail: (...args) => failures.push(args) },
    logToShell: () => {}, hydrateAux: async () => {},
    useSessions: { getState: () => ({ note: async () => {}, load: async () => {}, clear: () => {} }) },
    useFavorites: { getState: () => ({ load: () => {}, clear: () => {} }) },
    useSplit: { getState: () => ({ closeSplit: () => {} }) },
    setTimeout: (fn) => { const id = ++timerID; timers.set(id, fn); return id; },
    clearTimeout: (id) => timers.delete(id),
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
    console: { error: () => {} }, Map, Set, Promise, Error, Object,
  };
  const fm = vm.runInNewContext(source('lib/frontmatter.ts') + ';({parse,stringifyRaw})');
  Object.assign(context, fm);
  const editor = vm.runInNewContext(source('state/editorStore.ts')
    .replace('await import("@/state/vaultStore")', 'mockVault') + ';useEditor', context);
  context.useEditor = editor;
  const vaultStore = vm.runInNewContext(source('state/vaultStore.ts') + ';useVault', context);
  context.mockVault = { useVault: vaultStore };
  return { editor, vaultStore, backend, writes, failures, snapshots, fm,
    setPending: (value) => { pending = value; },
    failSnapshots: () => { snapshotError = new Error('disk full'); },
  };
}
module.exports = { harness, deferred, workflow, source, create };
