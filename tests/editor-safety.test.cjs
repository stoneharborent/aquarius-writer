const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, deferred, workflow } = require('./source-harness.cjs');

test('a later vault open waits for the earlier read, then loads its own content', async () => {
  const h = harness(), read = deferred();
  h.backend.readFileStamped = (wf) => wf === 'A' ? read.promise : Promise.resolve({ content: 'B content', stamp: { hash: 'B' } });
  const a = h.editor.getState().open('A', 'note.md');
  const b = h.editor.getState().open('B', 'note.md');
  read.resolve({ content: 'A content', stamp: { hash: 'A' } });
  await Promise.all([a, b]);
  assert.equal(h.editor.getState().docs['note.md'].workflowId, 'B');
  assert.equal(h.editor.getState().docs['note.md'].body, 'B content');
});

test('releasing a vault drains pending reads without publishing a late buffer', async () => {
  const h = harness(), read = deferred();
  h.backend.readFileStamped = () => read.promise;
  const open = h.editor.getState().open('A', 'note.md');
  const release = h.editor.getState().releaseWorkflow('A');
  read.resolve({ content: 'A content', stamp: { hash: 'A' } });
  await Promise.all([open, release]);
  assert.equal(Object.keys(h.editor.getState().docs).length, 0);
});

for (const action of ['open', 'close']) {
  test(`failed save cancels workflow ${action} and retains every buffer`, async () => {
    const h = harness();
    await h.vaultStore.getState().openWorkflow('A');
    await h.editor.getState().open('A', 'note.md');
    await h.editor.getState().open('A', 'clean.md');
    h.editor.getState().edit('note.md', 'precious unsaved text');
    h.backend.writeFile = async () => { throw new Error('disk full'); };
    if (action === 'open') await h.vaultStore.getState().openWorkflow('B');
    else await h.vaultStore.getState().closeWorkflow();
    assert.equal(h.vaultStore.getState().current.id, 'A');
    assert.equal(h.vaultStore.getState().loading, false);
    assert.equal(h.editor.getState().docs['note.md'].body, 'precious unsaved text');
    assert.ok(h.editor.getState().docs['clean.md']);
    assert.ok(h.failures.length);
  });
}

test('failed destination load leaves the current document usable', async () => {
  const h = harness();
  await h.vaultStore.getState().openWorkflow('A');
  await h.editor.getState().open('A', 'note.md');
  h.backend.loadWorkflow = async () => { throw new Error('drive unavailable'); };
  await h.vaultStore.getState().openWorkflow('B');
  assert.equal(h.vaultStore.getState().current.id, 'A');
  assert.equal(h.editor.getState().docs['note.md'].body, 'A original');
});

test('workflow open requests finish in requested order', async () => {
  const h = harness(), first = deferred(), entered = deferred(), calls = [];
  h.backend.loadWorkflow = async (id) => {
    calls.push(id);
    if (id === 'A') { entered.resolve(); return first.promise; }
    return workflow(id);
  };
  const a = h.vaultStore.getState().openWorkflow('A');
  await entered.promise;
  const b = h.vaultStore.getState().openWorkflow('B');
  assert.deepEqual(calls, ['A']);
  first.resolve(workflow('A'));
  await Promise.all([a, b]);
  assert.deepEqual(calls, ['A', 'B']);
  assert.equal(h.vaultStore.getState().current.id, 'B');
});

test('a stale watcher refresh cannot restore a workflow after switching', async () => {
  const h = harness(), refresh = deferred();
  await h.vaultStore.getState().openWorkflow('A');
  h.backend.loadWorkflow = (id) => id === 'A' ? refresh.promise : Promise.resolve(workflow(id));
  const pending = h.vaultStore.getState().refreshTree();
  await h.vaultStore.getState().openWorkflow('B');
  refresh.resolve(workflow('A'));
  await pending;
  assert.equal(h.vaultStore.getState().current.id, 'B');
});

test('successful close waits for the pending save and then releases the buffer', async () => {
  const h = harness(), write = deferred(), entered = deferred();
  await h.vaultStore.getState().openWorkflow('A');
  await h.editor.getState().open('A', 'note.md');
  h.editor.getState().edit('note.md', 'latest text');
  h.backend.writeFile = () => { entered.resolve(); return write.promise; };
  const close = h.vaultStore.getState().closeWorkflow();
  await entered.promise;
  assert.equal(h.vaultStore.getState().current.id, 'A');
  write.resolve({ status: 'written', stamp: { hash: 'latest text' } });
  await close;
  assert.equal(h.vaultStore.getState().current, null);
  assert.equal(Object.keys(h.editor.getState().docs).length, 0);
});

test('conflict resolution cannot apply another vault’s same-path conflict', async () => {
  const h = harness();
  await h.editor.getState().open('B', 'note.md');
  h.setPending({ workflowId: 'A', path: 'note.md', mine: 'A text', theirs: 'disk A' });
  await h.editor.getState().resolveConflict('note.md', 'keepMine');
  assert.equal(h.writes.length, 0);
  assert.equal(h.editor.getState().docs['note.md'].body, 'B original');
});

test('metadata survives a prose edit without losing nested fields', () => {
  const h = harness();
  const raw = '---\ntitle: Test\ntags:\n  - fiction\ncustom:\n  nested: keep-me\n---\n\nBody';
  const parsed = h.fm.parse(raw);
  assert.equal(h.fm.stringifyRaw(parsed.raw, 'New body'), raw.replace(/Body$/, 'New body'));
});

test('failed conflict-copy preserves the writer’s buffer', async () => {
  const h = harness();
  await h.editor.getState().open('A', 'note.md');
  h.editor.getState().edit('note.md', 'unsaved');
  h.setPending({ workflowId: 'A', path: 'note.md', mine: 'unsaved', theirs: 'disk' });
  await assert.rejects(h.editor.getState().resolveConflict('note.md', 'saveMineAsCopy'));
  assert.equal(h.editor.getState().docs['note.md'].body, 'unsaved');
});

test('failed protective snapshot aborts destructive resolution', async () => {
  const h = harness();
  await h.editor.getState().open('A', 'note.md');
  h.editor.getState().edit('note.md', 'unsaved');
  h.setPending({ workflowId: 'A', path: 'note.md', mine: 'unsaved', theirs: 'disk' });
  h.failSnapshots();
  await assert.rejects(h.editor.getState().resolveConflict('note.md', 'takeTheirs'));
  assert.equal(h.editor.getState().docs['note.md'].body, 'unsaved');
});

test('typing during a save stays unsaved until the newer revision is written', async () => {
  const h = harness(), first = deferred(), second = deferred(), entered = deferred();
  await h.editor.getState().open('A', 'note.md');
  h.editor.getState().edit('note.md', 'first');
  let count = 0;
  h.backend.writeFile = () => { if (++count === 1) return first.promise; entered.resolve(); return second.promise; };
  const save = h.editor.getState().flushSave('note.md');
  h.editor.getState().edit('note.md', 'second');
  first.resolve({ status: 'written', stamp: { hash: 'first' } });
  await entered.promise;
  const midway = h.editor.getState().docs['note.md'];
  assert.notEqual(midway.rev, midway.savedRev);
  second.resolve({ status: 'written', stamp: { hash: 'second' } });
  await save;
  const final = h.editor.getState().docs['note.md'];
  assert.equal(final.body, 'second');
  assert.equal(final.rev, final.savedRev);
});
