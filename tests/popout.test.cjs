// popoutStore's identity and host-side lifecycle, on the browser branch (no
// Tauri). The native close barrier itself needs the real shell.
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, source, create } = require('./source-harness.cjs');
const vm = require('node:vm');

function popoutHarness() {
  const h = harness();
  const opened = [];
  const failures = [];
  const reconciled = [];
  const fakeWindow = {
    open: (url, label) => {
      const listeners = {};
      const w = {
        url, label, closed: false,
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        close: () => { w.closed = true; listeners.beforeunload?.(); },
      };
      opened.push(w);
      return w;
    },
  };
  const editor = h.editor;
  const realReconcile = editor.getState().reconcile;
  editor.setState({ reconcile: async (wf) => { reconciled.push(wf); return realReconcile(wf); } });
  const context = {
    create, isTauriShell: () => false, detectPlatform: () => 'linux',
    useNotices: { getState: () => ({ fail: (...a) => failures.push(a) }) },
    useEditor: editor, location: { origin: 'http://localhost' }, window: fakeWindow,
    mockVault: { useVault: h.vaultStore },
    setTimeout, Map, Set, Promise, Error, Math, String, console,
  };
  const src = source('state/popoutStore.ts')
    .replace('await import("@/state/vaultStore")', 'mockVault')
    .replace(/declare global \{[\s\S]*?\n\}\n/, '');
  const exports = vm.runInNewContext(src + ';({ usePopout, popoutKey, popoutLabel, popoutUrl })', context);
  return { ...h, ...exports, opened, failures, reconciled };
}

test('the popout URL carries both the workflow and the path', () => {
  const p = popoutHarness();
  assert.equal(p.popoutUrl('wf 1', 'Drafts/Ch 01.md'), '/?popout=Drafts%2FCh%2001.md&workflow=wf%201');
});

test('labels are unique per workflow and per punctuation, and match the capability glob', () => {
  const p = popoutHarness();
  const a = p.popoutLabel('A', 'a b.md');
  const b = p.popoutLabel('A', 'a-b.md');
  const c = p.popoutLabel('B', 'a b.md');
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  for (const l of [a, b, c]) assert.match(l, /^aquarius-[A-Za-z0-9-]+$/);
  const long = p.popoutLabel('A', 'x/'.repeat(200) + 'y.md');
  assert.ok(long.length <= 64);
});

test('popping out saves the host buffer first, so the popout reads the latest text', async () => {
  const p = popoutHarness();
  await p.vaultStore.getState().openWorkflow('A');
  await p.editor.getState().open('A', 'note.md');
  p.editor.getState().edit('note.md', 'typed just now');
  await p.usePopout.getState().popOut('A', 'note.md');
  assert.equal(p.writes.at(-1).content, 'typed just now');
  assert.equal(p.opened.length, 1);
  assert.ok(p.usePopout.getState().isPopped('A', 'note.md'));
});

test('a host buffer that will not save is not popped out', async () => {
  const p = popoutHarness();
  await p.vaultStore.getState().openWorkflow('A');
  await p.editor.getState().open('A', 'note.md');
  p.editor.getState().edit('note.md', 'precious');
  p.backend.writeFile = async () => { throw new Error('disk full'); };
  await p.usePopout.getState().popOut('A', 'note.md');
  assert.equal(p.opened.length, 0);
  assert.equal(p.usePopout.getState().isPopped('A', 'note.md'), false);
  assert.equal(p.editor.getState().docs['note.md'].body, 'precious');
  assert.ok(p.failures.length);
});

test('the same path in another vault is a different popout', async () => {
  const p = popoutHarness();
  await p.usePopout.getState().popOut('A', 'note.md');
  assert.ok(p.usePopout.getState().isPopped('A', 'note.md'));
  assert.equal(p.usePopout.getState().isPopped('B', 'note.md'), false);
});

test('when the popout goes, the host re-reads the file it wrote', async () => {
  const p = popoutHarness();
  await p.vaultStore.getState().openWorkflow('A');
  await p.editor.getState().open('A', 'note.md');
  await p.usePopout.getState().popOut('A', 'note.md');
  // The popout saved; the watcher never told the host (own-write suppression).
  p.backend.readFileStamped = async () => ({ content: 'written in the popout', stamp: { hash: 'popout' } });
  p.usePopout.getState().reattach('A', 'note.md');
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(p.usePopout.getState().isPopped('A', 'note.md'), false);
  assert.deepEqual(p.reconciled, ['A']);
  assert.equal(p.editor.getState().docs['note.md'].body, 'written in the popout');
});

test('a popout of a vault the host has left does not touch the host', async () => {
  const p = popoutHarness();
  await p.vaultStore.getState().openWorkflow('A');
  await p.usePopout.getState().popOut('A', 'note.md');
  await p.vaultStore.getState().openWorkflow('B');
  p.usePopout.getState().reattach('A', 'note.md');
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(p.reconciled, []);
});
