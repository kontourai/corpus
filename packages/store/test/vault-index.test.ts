import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { KitDefaultStoreAdapter, KitObsidianStoreAdapter, standaloneFileMutationLock } from '../src/index.js';

const fixtures = fileURLToPath(new URL('./fixtures/kit-v1/', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const tsxLoader = createRequire(import.meta.url).resolve('tsx');
const KIT_IDS = ['kit-compiled-0001', 'kit-compiled-0002', 'kit-concept-0001', 'kit-person-0001', 'kit-raw-0001', 'kit-snapshot-0001'];

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

/** A fresh copy of a committed fixture; tests never write the committed bytes. */
function copy(name: 'kit-vault' | 'hybrid-store'): string {
  const base = mkdtempSync(join(tmpdir(), 'corpus-vault-index-'));
  temporary.push(base);
  const root = join(base, name);
  cpSync(join(fixtures, name), root, { recursive: true });
  return root;
}

function open<T>(Constructor: new (options: any) => T, root: string): T {
  return new Constructor({
    storeRoot: root,
    coordinationDirectory: join(root, '..', 'coordination'),
    coordinationIdentity: () => () => {},
    lock: standaloneFileMutationLock,
  });
}

/** sha256 of every file under root, except the migration's own directory. */
function tree(root: string, { skip = [] as string[] } = {}): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = relative(root, path).split('\\').join('/');
      if (rel === '.corpus-store-migration' || skip.includes(rel)) continue;
      if (entry.isDirectory()) walk(path);
      else result[rel] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

function migrate(root: string, ...flags: string[]) {
  const result = spawnSync(process.execPath, [tsx, cli, 'migrate', root, ...flags], { encoding: 'utf8', timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: result.stdout ? JSON.parse(result.stdout) : undefined };
}

async function snapshot(store: KitObsidianStoreAdapter) {
  return Promise.all(KIT_IDS.map((id) => store.get(id)));
}

describe('vault index selection', () => {
  test('a Knowledge Kit vault opens read-only through its kit-v1 index', async () => {
    const root = copy('kit-vault');
    const before = tree(root);
    const store = open(KitObsidianStoreAdapter, root);
    const concept = await store.get('kit-concept-0001');
    expect(concept?.body).toBe('Users stall at account setup. See [[kit-compiled-0002]].');
    expect((await store.get('research/onboarding-friction'))?.id).toBe('kit-concept-0001');
    expect((await store.listByType('compiled')).map((r) => r.id)).toEqual(['kit-compiled-0002']);
    expect((await store.listByType('compiled', { includeHistory: true })).map((r) => r.id).sort()).toEqual(['kit-compiled-0001', 'kit-compiled-0002']);
    expect(await store.listByType('snapshot')).toEqual([]);
    expect((await store.getLinks('kit-compiled-0001')).reverse).toContainEqual({ source_id: 'kit-compiled-0002', kind: 'supersedes' });
    for (const write of [
      () => store.create({ type: 'raw', title: 'New', body: 'body', category: 'research', provenance: { agent: 'tester' } }),
      () => store.update('kit-concept-0001', { body: 'changed' }, { agent: 'tester' }),
      () => store.retire('kit-concept-0001', 'retired', { agent: 'tester', rationale: 'r' }),
      () => store.reindex(),
    ]) {
      await expect(write()).rejects.toMatchObject({ code: 'READ_ONLY', message: expect.stringContaining('corpus-store migrate') });
    }
    expect(tree(root)).toEqual(before);
  });

  test('an occupied vault without an index is refused instead of read as empty', async () => {
    const root = copy('kit-vault');
    unlinkSync(join(root, '.graph-index.json'));
    const before = tree(root);
    const store = open(KitObsidianStoreAdapter, root);
    for (const call of [
      () => store.get('kit-concept-0001'),
      () => store.listByType('concept'),
      () => store.create({ type: 'raw', title: 'New', body: 'body', category: 'research', provenance: { agent: 'tester' } }),
    ]) {
      await expect(call()).rejects.toThrow(/holds records but has no path-index\.json/);
    }
    // Record notes alone, without any derived index, still count as occupied.
    unlinkSync(join(root, 'graph-index.json'));
    unlinkSync(join(root, 'alias-index.json'));
    await expect(store.listByType('concept')).rejects.toThrow(/holds records but has no path-index\.json/);
    const { 'graph-index.json': _graph, 'alias-index.json': _alias, ...notes } = before;
    expect(tree(root)).toEqual(notes);
  });

  test('a CRLF note alone prevents an unindexed vault from appearing empty', async () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-crlf-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = open(KitObsidianStoreAdapter, root);
    const file = join(root, 'external.md');
    writeFileSync(file, '---\r\nid: external\r\ntype: raw\r\n---\r\n\r\nText');
    const before = tree(root);
    await expect(store.listByType('raw')).rejects.toThrow(/holds records but has no path-index/);
    expect(tree(root)).toEqual(before);
  });

  test('a bare blank callout line keeps its CRLF on a metadata edit', async () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-raw-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = open(KitObsidianStoreAdapter, root);
    const id = await store.create({ type: 'raw', title: 'Quote', category: 'research', body: 'One\n\nTwo', provenance: { agent: 'tester' } });
    const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
    const edited = readFileSync(file, 'utf8').replace('\n> \n', '\n>\n').replace(/\r?\n/g, '\r\n');
    expect(edited).toContain('> One\r\n>\r\n> Two');
    writeFileSync(file, edited);
    await store.update(id, { tags: ['updated'] }, { agent: 'tester' });
    expect((await store.get(id))?.body).toBe('One\r\n\r\nTwo');
  });

  test('CRLF generated sections stay outside the note body after reopen', async () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-sections-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = open(KitObsidianStoreAdapter, root);
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const target = await store.create({ ...input, title: 'Target', body: 'Related note' });
    const id = await store.create({ ...input, title: 'Source', body: 'First\nSecond', links: [{ kind: 'related', target_id: target }] });
    const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
    const note = readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n');
    expect(note).toContain('\r\n## Related\r\n');
    writeFileSync(file, note);
    expect((await store.get(id))?.body).toBe('First\r\nSecond');
    await store.update(id, { tags: ['updated'] }, { agent: 'tester' });
    expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toBe('First\r\nSecond');
    const updated = readFileSync(file, 'utf8');
    expect(updated.match(/## Related/g)).toHaveLength(1);
    expect(updated).not.toMatch(/(?<!\r)\n|\r\r/);

    // Leave the envelope LF while a Windows editor changes the rendered tail.
    const mixed = updated.replace(/^[\s\S]*?---\r\n\r\n/, (header) => header.replace(/\r\n/g, '\n'));
    const extra = 'Keep this paragraph.\r\n\r\n## Related work\r\n\r\nKeep these interview findings.';
    writeFileSync(file, mixed + '\r\n\r\n' + extra);
    await store.update(id, { tags: ['again'] }, { agent: 'tester' });
    const body = (await open(KitObsidianStoreAdapter, root).get(id))?.body;
    expect(body).toContain(extra);
    expect(updated).toContain('[[target]]');
    expect(body).not.toContain('[[target]]');
    expect(readFileSync(file, 'utf8').match(/Keep these interview findings\./g)).toHaveLength(1);
  });

  test.each(['[[target]] interview notes [[another]]', '[[my-own-link]]', '[[target|my annotation]]'])(
    'CRLF edits inside a generated link row survive a metadata update (%s)',
    async (row) => {
      const base = mkdtempSync(join(tmpdir(), 'corpus-vault-row-'));
      temporary.push(base);
      const root = join(base, 'vault');
      const store = open(KitObsidianStoreAdapter, root);
      const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
      const target = await store.create({ ...input, title: 'Target', body: 'Related note' });
      const id = await store.create({ ...input, title: 'Source', body: 'First', links: [{ kind: 'related', target_id: target }] });
      const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
      const note = readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n');
      expect(note).toContain('## Related\r\n\r\n[[target]]');
      writeFileSync(file, note.replace('[[target]]', row));
      await store.update(id, { tags: ['updated'] }, { agent: 'tester' });
      expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toBe(
        'First\r\n\r\n## Related\r\n\r\n' + row,
      );
    },
  );

  test.each(['\n', '\r\n'])('LF and CRLF generated rows follow target renames and purge (%j)', async (eol) => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-move-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const reopen = () => new KitObsidianStoreAdapter({
      storeRoot: root, coordinationDirectory: join(base, 'coordination'),
      coordinationIdentity: () => () => {}, lock: standaloneFileMutationLock, allowPurge: true,
    });
    const store = reopen();
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const target = await store.create({ ...input, title: 'Old title', body: 'Target' });
    const links = [{ kind: 'related' as const, target_id: target, label: 'original label' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const edited = await store.create({ ...input, title: 'Other', body: 'Second', links });
    const index = JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8'));
    const file = join(root, index.by_id[id].path);
    const other = join(root, index.by_id[edited].path);
    const note = readFileSync(file, 'utf8').replace(/\r?\n/g, eol);
    const manual = readFileSync(other, 'utf8').replace('|original label]]', '|my annotation]]');
    writeFileSync(file, note);
    writeFileSync(other, manual);
    await store.update(target, { title: 'New title' }, { agent: 'editor' });
    expect(readFileSync(other, 'utf8')).toBe(manual);
    expect(readFileSync(file, 'utf8')).toBe(note.replace('[[old-title|', '[[new-title|'));
    expect((await reopen().get(id))?.body).toBe('First');
    expect((await reopen().get(edited))?.body).toContain('[[old-title|my annotation]]');
    await reopen().update(id, { tags: ['again'] }, { agent: 'tester' });
    await reopen().purge([target], { agent: 'tester', rationale: 'test erasure' });
    expect((await reopen().get(id))?.body).toBe('First');
    expect(readFileSync(file, 'utf8')).not.toMatch(/original label|old-title|new-title/);
    expect((await reopen().get(edited))?.body).toContain('[[old-title|my annotation]]');
  });

  test('CRLF generated forward links follow a newly created target', async () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-forward-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = open(KitObsidianStoreAdapter, root);
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const links = [{ kind: 'related' as const, target_id: 'future', label: 'Reference' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
    const note = readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n');
    expect(note).toContain('[[future|Reference]]');
    writeFileSync(file, note);
    await store.create({ ...input, id: 'future', title: 'Actual target', body: 'Target' });
    expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toBe('First');
    expect(readFileSync(file, 'utf8')).toBe(note.replace('[[future|', '[[actual-target|'));
  });

  test.each(['\n', '\r\n'])('LF and CRLF archived forward references survive reindex without leaking purged labels (%j)', async (eol) => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-archived-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = new KitObsidianStoreAdapter({
      storeRoot: root, coordinationDirectory: join(base, 'coordination'),
      coordinationIdentity: () => () => {}, lock: standaloneFileMutationLock, allowPurge: true,
    });
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const links = [{ kind: 'related' as const, target_id: 'future', label: 'private label' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const replacement = await store.create({ ...input, title: 'Replacement', body: 'Revision' });
    await store.supersede(replacement, [id], { agent: 'editor', rationale: 'revision' });
    await store.reindex();
    const index = JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8'));
    expect(index.by_id[id].archived).toBe(true);
    const file = join(root, index.by_id[id].path);
    const original = readFileSync(file, 'utf8').replace(/\r?\n/g, eol);
    expect(original).toContain('[[future|private label]]');
    writeFileSync(file, original);
    await store.create({ ...input, id: 'future', title: 'Actual target', body: 'Target' });
    expect(readFileSync(file, 'utf8')).toContain('[[actual-target|private label]]');
    await store.purge(['future'], { agent: 'tester', rationale: 'test erasure' });
    expect(readFileSync(file, 'utf8')).not.toContain('private label');
    expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toBe('First');
  });

  test.each(['\n', '\r\n'])('LF and CRLF pre-upgrade rename requires resolving ambiguous labels before purge (%j)', async (eol) => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-upgrade-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = new KitObsidianStoreAdapter({
      storeRoot: root, coordinationDirectory: join(base, 'coordination'),
      coordinationIdentity: () => () => {}, lock: standaloneFileMutationLock, allowPurge: true,
    });
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const target = await store.create({ ...input, title: 'Old title', body: 'Target' });
    const links = [{ kind: 'related' as const, target_id: target, label: 'private label' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const other = await store.create({ ...input, title: 'Second', body: 'Second', links });
    const index = JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8'));
    const file = join(root, index.by_id[id].path);
    const edited = join(root, index.by_id[other].path);
    const old = readFileSync(file, 'utf8').replace(/\r?\n/g, eol);
    const annotation = readFileSync(edited, 'utf8').replace('|private label]]', '|my note]]').replace(/\r?\n/g, eol);
    await store.update(target, { title: 'New title' }, { agent: 'editor' });
    // A pre-upgrade rename moved the target but left both referrers byte-identical.
    writeFileSync(file, old);
    writeFileSync(edited, annotation);
    const reopened = open(KitObsidianStoreAdapter, root);
    expect((await reopened.get(id))?.body).toContain('[[old-title|private label]]');
    const before = tree(root);
    await expect(store.previewPurge([target])).rejects.toThrow(/ambiguous link row/);
    await expect(store.purge([target], { agent: 'tester', rationale: 'test erasure' })).rejects.toThrow(/ambiguous link row/);
    expect(tree(root)).toEqual(before);
    await store.update(id, { tags: ['again'] }, { agent: 'editor' });
    await expect(store.previewPurge([target])).rejects.toThrow(/ambiguous link row/);
    // The owner verifies the old reference and explicitly removes that line.
    await store.update(id, { body: 'First' }, { agent: 'editor' });
    await store.purge([target], { agent: 'tester', rationale: 'test erasure' });
    expect(readFileSync(file, 'utf8')).not.toMatch(/old-title|private label/);
    expect((await open(KitObsidianStoreAdapter, root).get(other))?.body).toContain('[[old-title|my note]]');
  });

  test.each(['\n', '\r\n'])('LF and CRLF legacy forward IDs are recognizable before purge (%j)', async (eol) => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-legacy-forward-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = new KitObsidianStoreAdapter({
      storeRoot: root, coordinationDirectory: join(base, 'coordination'),
      coordinationIdentity: () => () => {}, lock: standaloneFileMutationLock, allowPurge: true,
    });
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const links = [{ kind: 'related' as const, target_id: 'future', label: 'private label' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
    const old = readFileSync(file, 'utf8').replace(/\r?\n/g, eol);
    await store.create({ ...input, id: 'future', title: 'New title', body: 'Target' });
    const created = (await store.get('future'))!.created_at;
    for (const updated of [created, new Date(Date.parse(created) + 1000).toISOString()]) {
      const ambiguous = old.replace(/^updated_at: .*$/m, 'updated_at: ' + JSON.stringify(updated));
      expect(ambiguous).not.toBe(old);
      writeFileSync(file, ambiguous);
      expect((await store.get(id))?.body).toContain('[[future|private label]]');
      await expect(store.previewPurge(['future'])).rejects.toThrow(/ambiguous link row/);
    }
    writeFileSync(file, old);
    await store.purge(['future'], { agent: 'tester', rationale: 'test erasure' });
    expect(readFileSync(file, 'utf8')).not.toContain('private label');
    expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toBe('First');
  });

  test.each(['\n', '\r\n'])('LF and CRLF target edits after a previous rename survive metadata updates (%j)', async (eol) => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-user-target-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = open(KitObsidianStoreAdapter, root);
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const target = await store.create({ ...input, title: 'Old title', body: 'Target' });
    await store.update(target, { title: 'New title' }, { agent: 'editor' });
    for (const label of ['private label', undefined]) {
      const links = [{ kind: 'related' as const, target_id: target, label }];
      const id = await store.create({ ...input, title: 'Source', body: 'First', links });
      const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
      const manual = readFileSync(file, 'utf8').replace('[[new-title', '[[my-own-link').replace(/\r?\n/g, eol);
      expect(manual).toContain('[[my-own-link');
      writeFileSync(file, manual);
      await store.update(id, { tags: ['again'] }, { agent: 'editor' });
      expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toContain('[[my-own-link');
    }
  });

  test.each([
    { eol: '\n', reindex: false },
    { eol: '\r\n', reindex: false },
    { eol: '\n', reindex: true },
    { eol: '\r\n', reindex: true },
  ])('LF and CRLF ambiguous erasure checks multiline labels before and after reindex (%j)', async ({ eol, reindex }) => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-ambiguous-label-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = new KitObsidianStoreAdapter({
      storeRoot: root, coordinationDirectory: join(base, 'coordination'),
      coordinationIdentity: () => () => {}, lock: standaloneFileMutationLock, allowPurge: true,
    });
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const target = await store.create({ ...input, title: 'New title', body: 'Target' });
    const links = [{ kind: 'related' as const, target_id: target, label: 'private label' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
    // Before reindex only the graph remembers the old label. Afterwards only
    // the single-line rendering of the note's multiline label matches the row.
    const label = reindex ? 'private\\nlabel' : 'different\\nlabel';
    const note = readFileSync(file, 'utf8').replace('label: private label', 'label: "' + label + '"')
      .replace('[[new-title|', '[[old-title|').replace(/\r?\n/g, eol);
    expect(note).toContain('label: "' + label + '"');
    expect(note).toContain('[[old-title|private label]]');
    writeFileSync(file, note);
    if (reindex) {
      await store.reindex();
      const graph = JSON.parse(readFileSync(join(root, 'graph-index.json'), 'utf8'));
      expect(graph.forward[id][0].label).toBe('private\nlabel');
    }
    const before = tree(root);
    await expect(store.previewPurge([target])).rejects.toThrow(/ambiguous link row/);
    await expect(store.purge([target], { agent: 'tester', rationale: 'test erasure' })).rejects.toThrow(/ambiguous link row/);
    expect(tree(root)).toEqual(before);
    writeFileSync(file, note.replace('|private label]]', '|my annotation]]'));
    await store.purge([target], { agent: 'tester', rationale: 'test erasure' });
    expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toContain('[[old-title|my annotation]]');
  });

  test('CRLF user annotation survives an unrelated multiline frontmatter label', async () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-label-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const store = open(KitObsidianStoreAdapter, root);
    const input = { type: 'concept' as const, category: 'research', provenance: { agent: 'tester' } };
    const target = await store.create({ ...input, title: 'Target', body: 'Target' });
    const links = [{ kind: 'related' as const, target_id: target, label: 'placeholder' }];
    const id = await store.create({ ...input, title: 'Source', body: 'First', links });
    const file = join(root, JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8')).by_id[id].path);
    const note = readFileSync(file, 'utf8').replace('label: placeholder', 'label: "edited\\nlabel"')
      .replace('|placeholder]]', '|my annotation]]').replace(/\r?\n/g, '\r\n');
    writeFileSync(file, note);
    await store.update(id, { tags: ['again'] }, { agent: 'tester' });
    expect((await open(KitObsidianStoreAdapter, root).get(id))?.body).toContain('[[target|my annotation]]');
  });

  test('an empty root or one with only plain notes opens as a new vault', async () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-vault-plain-'));
    temporary.push(base);
    const root = join(base, 'vault');
    const empty = open(KitObsidianStoreAdapter, root);
    expect(await empty.listByType('raw')).toEqual([]);
    writeFileSync(join(root, 'README.md'), '# Notes\n\nA plain note without frontmatter.\n');
    writeFileSync(join(root, 'tagged.md'), '---\naliases: [plain]\n---\n\nFrontmatter without a record id or type.\n');
    const id = await empty.create({ type: 'raw', title: 'First', body: 'body', category: 'research', provenance: { agent: 'tester' } });
    expect((await empty.get(id))?.title).toBe('First');
  });

  test('both path indexes at once is a conflict', async () => {
    const root = copy('kit-vault');
    copyFileSync(join(root, '.graph-index.json'), join(root, 'path-index.json'));
    const before = tree(root);
    await expect(open(KitObsidianStoreAdapter, root).get('kit-concept-0001')).rejects.toThrow(/both path-index\.json and \.graph-index\.json/);
    const refused = migrate(root);
    expect(refused.status).toBe(1);
    expect(refused.json.problems.join('\n')).toMatch(/both path-index\.json and \.graph-index\.json exist/);
    expect(tree(root)).toEqual(before);
  });
});

describe('corpus-store migrate', () => {
  test('resumes verification after a process dies after conversion, and refuses changed bytes', () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-migration-crash-'));
    temporary.push(base);
    const runner = join(base, 'interrupt.mjs');
    const migrationModule = new URL('../src/migrate.ts', import.meta.url).href;
    const lockModule = new URL('../src/standalone-lock.ts', import.meta.url).href;
    writeFileSync(runner, `import { migrateVaultIndex } from ${JSON.stringify(migrationModule)};
import { standaloneFileMutationLock } from ${JSON.stringify(lockModule)};
import { join } from 'node:path';
const root = process.argv[2];
await migrateVaultIndex({ root, coordinationDirectory: join(root, '.corpus-store-migration/coordination'),
  coordinationIdentity: () => () => {}, lock: standaloneFileMutationLock,
  transactionObserver(operation, outcome) {
    if (operation === 'migrate-vault-index' && outcome === 'applied') process.kill(process.pid, 'SIGKILL');
  },
});
`);
    for (const damage of ['none', 'record', 'saved-index']) {
      const root = copy('kit-vault');
      const interrupted = spawnSync(process.execPath, ['--import', tsxLoader, runner, root], { encoding: 'utf8', timeout: 120_000 });
      expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL');
      const manifestPath = join(root, '.corpus-store-migration/manifest.json');
      expect(JSON.parse(readFileSync(manifestPath, 'utf8')).state).toBe('migrated');
      expect(existsSync(join(root, 'path-index.json'))).toBe(true);
      expect(existsSync(join(root, '.graph-index.json'))).toBe(false);
      const checked = migrate(root, '--check');
      expect(checked.status).toBe(1);
      expect(checked.json.problems.join('\n')).toContain('verification is incomplete');
      if (damage === 'record') writeFileSync(join(root, 'research/onboarding-friction.md'), 'later edit');
      if (damage === 'saved-index') writeFileSync(join(root, '.corpus-store-migration/kit-v1-path-index.json'), '{}');
      const before = tree(root);
      const resumed = migrate(root);
      expect(resumed.status, resumed.stderr).toBe(damage === 'none' ? 0 : 1);
      expect(JSON.parse(readFileSync(manifestPath, 'utf8')).state).toBe(damage === 'none' ? 'verified' : 'migrated');
      if (damage !== 'none') expect(resumed.json.problems.join('\n')).toMatch(/changed|does not match/);
      expect(tree(root)).toEqual(before);
    }
  });

  test('converts a Kit vault, changes only the index, and the package reads every record identically', async () => {
    const root = copy('kit-vault');
    const originalIndex = readFileSync(join(root, '.graph-index.json'));
    const records = await snapshot(open(KitObsidianStoreAdapter, root));
    const before = tree(root);
    const checked = migrate(root, '--check');
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.json).toMatchObject({ outcome: 'checked', records: 6, archived: 1, unindexedMarkdown: [] });
    expect(tree(root)).toEqual(before);
    expect(existsSync(join(root, '.corpus-store-migration', 'manifest.json'))).toBe(false);

    const migrated = migrate(root);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.json).toMatchObject({ outcome: 'migrated', records: 6, archived: 1, files: 8 });
    const unchanged = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([file]) => file !== '.graph-index.json' && file !== 'path-index.json'));
    expect(unchanged(tree(root))).toEqual(unchanged(before));
    expect(existsSync(join(root, '.graph-index.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'path-index.json'), 'utf8'))).toEqual(JSON.parse(originalIndex.toString('utf8')));
    expect(readFileSync(join(root, '.corpus-store-migration', 'kit-v1-path-index.json'))).toEqual(originalIndex);
    const manifest = JSON.parse(readFileSync(join(root, '.corpus-store-migration', 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ state: 'verified', from: { format: 'kit-v1', sha256: createHash('sha256').update(originalIndex).digest('hex') }, to: { format: 'path-index' } });
    expect(manifest.files).toEqual(unchanged(before));
    expect(createHash('sha256').update(readFileSync(join(root, '.corpus-store-migration', 'manifest.json'))).digest('hex')).toBe(migrated.json.manifestSha256);

    const store = open(KitObsidianStoreAdapter, root);
    expect(await snapshot(store)).toEqual(records);
    const id = await store.create({ type: 'raw', title: 'After migration', body: 'body', category: 'research', provenance: { agent: 'tester' } });
    expect((await store.get(id))?.title).toBe('After migration');
    expect(migrate(root).json.outcome).toBe('already-migrated');
  });

  test('converts the hybrid store without touching the default-store records that share its root', async () => {
    const root = copy('hybrid-store');
    const defaults = open(KitDefaultStoreAdapter, root);
    const defaultRecords = await defaults.listByType('raw', { includeHistory: true });
    const vaultRecords = await snapshot(open(KitObsidianStoreAdapter, root));
    const before = tree(root);
    const migrated = migrate(root);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.json).toMatchObject({ outcome: 'migrated', records: 6, unindexedMarkdown: ['records/kit-default-compiled-0001.md', 'records/kit-default-raw-0001.md'] });
    const after = tree(root);
    for (const file of ['records/kit-default-raw-0001.md', 'records/kit-default-compiled-0001.md', 'cache-version.json', 'graph-index.json', 'alias-index.json']) {
      expect(after[file], file).toBe(before[file]);
    }
    expect(await defaults.listByType('raw', { includeHistory: true })).toEqual(defaultRecords);
    expect(await snapshot(open(KitObsidianStoreAdapter, root))).toEqual(vaultRecords);
  });

  test('reverses only while the bytes still match, and never overwrites a later edit', async () => {
    const root = copy('kit-vault');
    const before = tree(root);
    expect(migrate(root).status).toBe(0);
    const reversed = migrate(root, '--reverse');
    expect(reversed.status, reversed.stderr).toBe(0);
    expect(reversed.json.outcome).toBe('reversed');
    expect(tree(root)).toEqual(before);
    expect(existsSync(join(root, 'path-index.json'))).toBe(false);

    expect(migrate(root).status).toBe(0);
    const store = open(KitObsidianStoreAdapter, root);
    await store.update('kit-concept-0001', { body: 'Edited after the migration.' }, { agent: 'tester' });
    const edited = tree(root);
    const refused = migrate(root, '--reverse');
    expect(refused.status).toBe(1);
    // A body edit leaves path-index.json as written; the edited note alone blocks reversal.
    expect(refused.json.problems).toEqual(['research/onboarding-friction.md changed']);
    expect(tree(root)).toEqual(edited);
    expect((await store.get('kit-concept-0001'))?.body).toBe('Edited after the migration.');

    // A retitle moves the note, which also changes path-index.json.
    await store.update('kit-person-0001', { title: 'Renamed Interviewee' }, { agent: 'tester' });
    const moved = migrate(root, '--reverse');
    expect(moved.status).toBe(1);
    expect(moved.json.problems).toEqual(expect.arrayContaining([
      'path-index.json changed after the migration',
      'people/example-interviewee.md was removed',
      'people/renamed-interviewee.md was added',
    ]));
  });

  test('refuses an inexact Kit index and writes nothing', () => {
    const cases: Array<[string, (root: string) => void, RegExp]> = [
      ['missing note', (root) => unlinkSync(join(root, 'people', 'example-interviewee.md')), /kit-person-0001: people\/example-interviewee\.md does not exist/],
      ['wrong identity', (root) => {
        const index = JSON.parse(readFileSync(join(root, '.graph-index.json'), 'utf8'));
        const [a, b] = ['kit-person-0001', 'kit-raw-0001'];
        [index.by_id[a].path, index.by_id[b].path] = [index.by_id[b].path, index.by_id[a].path];
        index.by_path[index.by_id[a].path] = a;
        index.by_path[index.by_id[b].path] = b;
        writeFileSync(join(root, '.graph-index.json'), JSON.stringify(index));
      }, /kit-person-0001: research\/interviews\/sources\/interview-notes\.md has frontmatter id "kit-raw-0001"/],
      ['archived flag', (root) => {
        const index = JSON.parse(readFileSync(join(root, '.graph-index.json'), 'utf8'));
        index.by_id['kit-compiled-0001'].archived = false;
        writeFileSync(join(root, '.graph-index.json'), JSON.stringify(index));
      }, /kit-compiled-0001: archived is false but the path is archive\//],
      ['no index', (root) => unlinkSync(join(root, '.graph-index.json')), /neither path-index\.json nor \.graph-index\.json exists/],
    ];
    for (const [label, damage, problem] of cases) {
      const root = copy('kit-vault');
      damage(root);
      const before = tree(root);
      const refused = migrate(root);
      expect(refused.status, label).toBe(1);
      expect(refused.json.outcome, label).toBe('refused');
      expect(refused.json.problems.join('\n'), label).toMatch(problem);
      expect(tree(root), label).toEqual(before);
      expect(existsSync(join(root, '.corpus-store-migration', 'manifest.json')), label).toBe(false);
    }
  });

  test('usage errors exit 2', () => {
    for (const args of [[], ['migrate'], ['convert', '.'], ['migrate', '.', '--bogus'], ['migrate', '.', '--check', '--reverse']]) {
      const result = spawnSync(process.execPath, [tsx, cli, ...args], { encoding: 'utf8' });
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('usage: corpus-store migrate');
    }
  });
});
