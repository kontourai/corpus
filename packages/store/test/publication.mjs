import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertAdapterBoundTo, initializeRootBinding, KitDefaultStoreAdapter } from '@kontourai/corpus-store';

// Run against built exports, including from a packed consumer. Only one process
// accesses each store at a time, so a crashed child cannot strand a host lock.
const [, , phase, directory] = process.argv;
const base = directory ?? fs.mkdtempSync(join(tmpdir(), 'corpus-publication-'));
const options = {
  storeRoot: join(base, 'store'),
  coordinationDirectory: join(base, 'private'),
  coordinationIdentity: () => () => {},
  lock: () => () => {},
  allowPurge: true,
};
const root = options.storeRoot;
const marker = join(root, '.corpus-root-id');
const journal = join(root, '.station-knowledge-transaction.json');
const open = () => new KitDefaultStoreAdapter(options);
const create = store => store.create({
  id: 'example', type: 'raw', title: 'Example', body: 'private content',
  category: 'testing', provenance: { agent: 'test' },
});
const purge = store => store.purge(['example'], { agent: 'test', rationale: 'requested' });
function crash(point) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), point, base], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 23, child.error?.message ?? child.stderr);
}

if (phase === 'before-link' || phase === 'after-link') {
  const link = fs.linkSync;
  fs.linkSync = (...args) => {
    if (phase === 'after-link') link(...args);
    process.exit(23);
  };
  syncBuiltinESMExports();
  open();
} else if (phase) {
  const store = open();
  store.files.hooks[phase] = () => process.exit(23);
  if (phase === 'afterFilePublish') await create(store);
  else await purge(store);
} else {
  try {
    fs.mkdirSync(options.coordinationDirectory, { mode: 0o700 });
    if (process.platform === 'win32') {
      assert.throws(() => new KitDefaultStoreAdapter({ ...options, requireDirectorySync: true }), /Directory fsync/);
      assert.equal(fs.existsSync(root), false);
      fs.mkdirSync(root);
      await assert.rejects(initializeRootBinding({ ...options, requireDirectorySync: true }), /Directory fsync/);
      assert.deepEqual(fs.readdirSync(root), []);
      fs.rmdirSync(root);
    }
    const first = new KitDefaultStoreAdapter({ ...options, lock() { throw Error('unexpected lock'); } });
    assertAdapterBoundTo(first, root);
    assert.equal(open().rootBinding(), first.rootBinding());
    const other = new KitDefaultStoreAdapter({ ...options, storeRoot: join(base, 'other') });
    assert.throws(() => assertAdapterBoundTo(other, root), { code: 'ROOT_BINDING_MISMATCH' });
    fs.rmSync(root, { recursive: true });

    for (const point of ['before-link', 'after-link']) {
      crash(point);
      assert.equal(fs.existsSync(marker), point === 'after-link');
      const prior = fs.existsSync(marker) && fs.readFileSync(marker, 'utf8');
      assert.throws(() => assertAdapterBoundTo(open(), root), { code: 'ROOT_BINDING_MISMATCH' });
      await initializeRootBinding(options);
      assertAdapterBoundTo(open(), root);
      if (prior) {
        assert.equal(fs.readFileSync(marker, 'utf8'), prior);
        assert.deepEqual(fs.readdirSync(root), ['.corpus-root-id']);
      }
      fs.rmSync(root, { recursive: true });
    }

    const flush = fs.fsyncSync;
    const fail = () => { throw Object.assign(Error('injected I/O failure'), { code: 'EPERM' }); };
    try {
      fs.fsyncSync = fd => fs.fstatSync(fd).isFile() ? fail() : flush(fd);
      syncBuiltinESMExports();
      assert.throws(open, { code: 'EPERM' });
      assert.equal(fs.existsSync(marker), false);
      fs.rmSync(root, { recursive: true });
      fs.fsyncSync = fd => fs.fstatSync(fd).isDirectory() ? fail() : flush(fd);
      syncBuiltinESMExports();
      if (process.platform === 'win32') open();
      else assert.throws(open, { code: 'EPERM' });
      assert.equal(fs.existsSync(marker), true);
      fs.fsyncSync = fail;
      syncBuiltinESMExports();
      await assert.rejects(create(open()));
      assert.equal(fs.existsSync(journal), false);
    } finally {
      fs.fsyncSync = flush;
      syncBuiltinESMExports();
    }
    // The prepared journal flush succeeds, then the first target flush fails.
    let writes = 0;
    try {
      fs.fsyncSync = fd => fs.fstatSync(fd).isFile() && ++writes === 2 ? fail() : flush(fd);
      syncBuiltinESMExports();
      await assert.rejects(create(open()));
      assert.ok(writes >= 2);
    } finally {
      fs.fsyncSync = flush;
      syncBuiltinESMExports();
    }
    assert.equal(await open().get('example'), null);
    const binding = open().rootBinding();
    crash('afterFilePublish');
    assert.equal(JSON.parse(fs.readFileSync(journal)).phase, 'prepared');
    assert.equal(await open().get('example'), null);
    assert.equal(fs.existsSync(journal), false);
    await create(open());
    assert.equal((await open().get('example')).body, 'private content');
    crash('afterCommitMarker');
    const committed = JSON.parse(fs.readFileSync(journal));
    assert.equal(committed.phase, 'committed');
    assert.ok(committed.entries.every(entry => entry.before === null));
    const unlink = fs.unlinkSync;
    try {
      fs.unlinkSync = path => path === journal ? fail() : unlink(path);
      syncBuiltinESMExports();
      await assert.rejects(open().get('example'));
      assert.equal(fs.existsSync(journal), true);
    } finally {
      fs.unlinkSync = unlink;
      syncBuiltinESMExports();
    }
    assert.equal((await open().get('example')).status, 'purged');
    assert.equal(fs.existsSync(journal), false);
    assert.equal(open().rootBinding(), binding);
    console.log('Store publication and restart passed', process.platform, process.version);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}
