import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DomUtils, parseDocument } from 'htmlparser2';
import { UsageError } from './errors.mjs';
import { MERMAID_INTEGRITY, MERMAID_VERSION } from './site-template.mjs';

// Read once, before replacing output. Write the exact bytes we checked.
export function offlineRuntime(file) {
  if (file === undefined) return null;
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch {
    throw new UsageError('Cannot read --offline-mermaid file');
  }
  if ('sha384-' + createHash('sha384').update(bytes).digest('base64') !== MERMAID_INTEGRITY)
    throw new UsageError(`--offline-mermaid requires the pinned Mermaid ${MERMAID_VERSION} dist/mermaid.min.js`);
  return bytes;
}

// Only the sanitized article, never the template, cards, or bundle-only text.
// Keep the browser order, including multiple diagrams under a single heading.
export function outline(html) {
  const headings = [];
  const diagrams = [];
  const nodes = DomUtils.findAll(
    node => /^h[1-6]$/.test(node.name) || (node.name === 'pre' && node.attribs.class?.split(/\s+/).includes('mermaid')),
    parseDocument(html).children,
  );
  for (const node of nodes) {
    if (node.name === 'pre') {
      diagrams.push({ ordinal: diagrams.length + 1, heading: headings.at(-1) ?? null });
      continue;
    }
    const anchor = node.attribs.id;
    if (!anchor) continue;
    const title = node.children.filter(child => child.attribs?.class !== 'anchor')
      .map(child => DomUtils.textContent(child)).join('').trim();
    headings.push({ anchor, title, level: Number(node.name[1]) });
  }
  return { headings, diagrams };
}
