import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { commitAll, fixtureRepo, runCli, scratch } from './helpers.mjs';

function sample(t) {
  const repo = fixtureRepo(t, 'valid', { as: 'sample' });
  const out = path.join(scratch(t), 'site');
  const build = (...flags) => runCli(['build', '--root', repo, '--out', out, ...flags]);
  const read = file => readFileSync(path.join(out, file), 'utf8');
  return { repo, out, build, read };
}

test('portable pages index the rendered article, including repeated headings and multiple diagrams', async t => {
  const { repo, out, build, read } = sample(t);
  const file = path.join(repo, 'corpus.json');
  const manifest = JSON.parse(readFileSync(file));
  manifest.redirects = { 'old.html': 'https://example.org/moved', 'local.html': 'README.md#install' };
  manifest.documents.push({ source: 'CONTRIBUTING.md', section: 'Hidden', publish: false });
  writeFileSync(file, JSON.stringify(manifest));
  const fence = '\n\n```mermaid\ngraph TD\nA-->B\n```\n';
  appendFileSync(path.join(repo, 'docs/concepts.md'), '\n## A *small* & useful map\n## A *small* & useful map\n' + fence.repeat(2));
  const sha = commitAll(repo, 'offline fixture');
  let result = await build('--offline');
  assert.equal(result.status, 0, result.output);
  const index = JSON.parse(read('offline-index.json'));
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.sha, sha);
  assert.equal(index.pages.length, 4);
  const page = index.pages.find(p => p.path === 'docs/concepts.html');
  assert.equal(page.headings.at(-1).title, 'A small & useful map');
  assert.match(page.headings.at(-1).anchor, /-1$/);
  assert.deepEqual(page.diagrams, [1, 2].map(ordinal => ({ ordinal, heading: page.headings.at(-1) })));
  const html = read(page.path);
  assert.ok(html.includes('id="' + page.headings.at(-1).anchor + '"'));
  assert.match(html, /no-referrer/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /<pre class="mermaid"/);
  assert.doesNotMatch(html, /<script/);
  for (const stub of ['local.html', 'old.html']) {
    assert.doesNotMatch(read(stub), /<script|refresh/);
    assert.match(read(stub), /<a href=/);
  }
  result = await build();
  assert.equal(result.status, 0, result.output);
  assert.ok(!existsSync(path.join(out, 'offline-index.json')));
  assert.match(read(page.path), /cdn\.jsdelivr\.net/);
});

test('bad runtime fails before replacing a known good build', async t => {
  const { repo, build, read } = sample(t);
  const first = await build();
  assert.equal(first.status, 0, first.output);
  const before = read('index.html');
  for (const [args, reason] of [
    [['--offline-mermaid', 'x'], /requires --offline/],
    [['--offline', '--offline-mermaid', path.join(repo, 'absent')], /Cannot read/],
    [['--offline', '--offline-mermaid', path.join(repo, 'README.md')], /requires the pinned Mermaid/],
  ]) {
    const result = await build(...args);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, reason);
    assert.equal(read('index.html'), before);
  }
});

test('an embedded asset cannot replace the offline index', async t => {
  const { repo, build } = sample(t);
  writeFileSync(path.join(repo, 'offline-index.json'), '{}');
  appendFileSync(path.join(repo, 'README.md'), '\n![Example](offline-index.json)\n');
  commitAll(repo, 'collision');
  const result = await build('--offline');
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Offline output collision/);
});
