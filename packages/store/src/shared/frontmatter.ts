import { dump, FAILSAFE_SCHEMA, CORE_SCHEMA, EVENT_ID, SCALAR_STYLE, getScalarValue, parseEvents, load, type Event, type ScalarEvent, type LoadOptions } from 'js-yaml';

interface ParsedMarkdown { meta: Record<string, unknown>; body: string }
type Path = (string | number)[];
interface SourceNode { kind: 'scalar' | 'mapping' | 'sequence' | 'alias'; start: number; end: number; scalar?: ScalarEvent; pairs?: { key: SourceNode; value: SourceNode; name: string }[]; items?: SourceNode[] }
interface SavedScalar { key: string; start: number; end: number; value: string }
interface SourceState { yaml: string; scalars: SavedScalar[]; eol: string }
// Enumerable symbols survive the record spreads in both adapters; YAML and JSON omit them.
const SOURCE = Symbol('corpus.frontmatter.source');
const ROOT_STRINGS = new Set(['id', 'type', 'title', 'category', 'status', 'created_at', 'updated_at', 'expires_at', '_body_sentinel']);
const PROVENANCE_STRINGS = new Set(['agent', 'session_id', 'note']);
const SOURCE_REF_STRINGS = new Set(['kind', 'harness', 'session_id', 'transcript_ref', 'sitting_id']);
const LINK_STRINGS = new Set(['target_id', 'kind', 'label']);
const LOG_STRINGS = new Set(['op', 'at', 'agent', 'note']);
const EVIDENCE_STRINGS: Record<string, Set<string>> = {
  update: new Set(), link: new Set(),
  propose: new Set(['concept_id', 'proposer_id', 'proposal']),
  apply: new Set(['proposer_id', 'rationale']),
  reject: new Set(['proposer_id', 'reason']),
  'superseded-by': new Set(['superseded_by_id']),
  retire: new Set(['targetStatus', 'rationale', 'implementedByRef', 'supersededByRef']),
  purged: new Set(['cause']),
};
function at(value: unknown, path: Path): unknown {
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string | number, unknown>)[key];
  }
  return value;
}
/** All fields written by Station are enumerated here; unknown extensions use lossless core scalars. */
function fieldType(path: Path, meta: unknown): 'string' | 'number' | 'container' | 'unknown' {
  const [root, index, key, evidenceKey, item, linkKey] = path;
  if (path.length === 1) {
    if (ROOT_STRINGS.has(String(root))) return 'string';
    if (root === 'ttl_seconds' || root === 'confidence') return 'number';
    if (['tags', 'aliases', 'links', 'provenance', 'mutation_log'].includes(String(root))) return 'container';
  }
  if (['tags', 'aliases'].includes(String(root)) && path.length === 2) return 'string';
  if (root === 'provenance') {
    if (path.length === 2 && PROVENANCE_STRINGS.has(String(index))) return 'string';
    if (index === 'source_ids') return path.length === 2 ? 'container' : 'string';
    if (index === 'source_refs' && path.length === 4 && typeof key === 'number' && SOURCE_REF_STRINGS.has(String(evidenceKey))) return 'string';
  }
  if (root === 'links') {
    if (path.length === 2) return 'container';
    if (path.length === 3 && LINK_STRINGS.has(String(key))) return 'string';
  }
  if (root === 'mutation_log') {
    if (path.length === 2) return 'container';
    if (path.length === 3 && LOG_STRINGS.has(String(key))) return 'string';
    const operation = at(meta, ['mutation_log', index, 'op']);
    if (path.length === 3 && key === 'rationale' && ['supersede', 'superseded-by', 'purged', 'support-purged', 'reference-purged'].includes(String(operation))) return 'string';
    if (path.length === 3 && key === 'new_id' && operation === 'superseded-by') return 'string';
    if (key === 'evidence') {
      if (path.length === 3) return 'container';
      const op = at(meta, ['mutation_log', index, 'op']);
      if (path.length === 4 && EVIDENCE_STRINGS[String(op)]?.has(String(evidenceKey))) return 'string';
      if (op === 'supersede' && evidenceKey === 'superseded_count' && path.length === 4) return 'number';
      if (op === 'update' && evidenceKey === 'fields') return path.length === 4 ? 'container' : 'string';
      if ((op === 'purged' && evidenceKey === 'via') || (['support-purged', 'reference-purged'].includes(String(op)) && evidenceKey === 'purged_ids')) {
        return path.length === 4 ? 'container' : 'string';
      }
      if (op === 'link' && evidenceKey === 'added') {
        if (path.length <= 5) return 'container';
        if (path.length === 6 && typeof item === 'number' && LINK_STRINGS.has(String(linkKey))) return 'string';
      }
    }
  }
  return 'unknown';
}
function sourceTree(source: string, options?: Pick<LoadOptions, 'maxDepth'>): SourceNode {
  const events = parseEvents(source, options ?? {});
  let cursor = 1; // document event
  function node(): SourceNode {
    const event: Event = events[cursor++];
    if (event.type === EVENT_ID.SCALAR) {
      const quoted = event.style === SCALAR_STYLE.SINGLE_QUOTED || event.style === SCALAR_STYLE.DOUBLE_QUOTED;
      return { kind: 'scalar', start: event.valueStart - (quoted ? 1 : 0), end: event.valueEnd + (quoted ? 1 : 0), scalar: event };
    }
    if (event.type === EVENT_ID.ALIAS) return { kind: 'alias', start: event.anchorStart - 1, end: event.anchorEnd };
    if (event.type !== EVENT_ID.MAPPING && event.type !== EVENT_ID.SEQUENCE) throw new Error('Invalid frontmatter event tree');
    const result: SourceNode = { kind: event.type === EVENT_ID.MAPPING ? 'mapping' : 'sequence', start: event.start, end: event.start };
    if (result.kind === 'mapping') {
      result.pairs = [];
      while (events[cursor].type !== EVENT_ID.POP) {
        const key = node();
        const value = node();
        if (!key.scalar) throw new Error('Frontmatter keys must be scalar');
        result.pairs.push({ key, value, name: getScalarValue(source, key.scalar) });
        result.end = Math.max(result.end, value.end);
      }
    } else {
      result.items = [];
      while (events[cursor].type !== EVENT_ID.POP) {
        const child = node(); result.items.push(child); result.end = Math.max(result.end, child.end);
      }
    }
    cursor++;
    // Flow closing delimiters are outside the last child's source range.
    if (event.style === 2) result.end = source.indexOf(result.kind === 'mapping' ? '}' : ']', result.end) + 1;
    return result;
  }
  return node();
}
function lossyScalars(root: SourceNode, source: string, meta: unknown, core: unknown): SavedScalar[] {
  const saved: SavedScalar[] = [];
  for (const pair of root.pairs ?? []) {
    const scalar = pair.value.scalar;
    const value = at(meta, [pair.name]);
    if (fieldType([pair.name], meta) !== 'unknown' || !scalar || scalar.style !== SCALAR_STYLE.PLAIN || scalar.anchorStart !== -1 || scalar.tagStart !== -1 || typeof value !== 'string' || at(core, [pair.name]) === value) continue;
    const text = source.slice(pair.value.start, pair.value.end);
    if (/[\r\n]/.test(text)) continue;
    // Retained text must remain a legal plain scalar with exactly this string value.
    try {
      const reread = load(`value: ${text}`, { schema: FAILSAFE_SCHEMA }) as Record<string, unknown>;
      if (reread.value === value) saved.push({ key: pair.name, start: pair.value.start, end: pair.value.end, value });
    } catch { /* Invalid legacy tokens are serialized as quoted strings. */ }
  }
  return saved;
}
function repairDash(source: string): { source: string; originalOffset: (offset: number) => number } {
  const edits: { start: number; end: number; replacement: string }[] = [];
  // Old scalar writers emitted these invalid plain mapping values, including extension fields.
  const pattern = /^( *)(?:- )?[^:\n]+: (-[^\r\n]*)$/gm;
  for (const match of source.matchAll(pattern)) {
    const rawValue = match[2];
    const comment = rawValue.indexOf(" #");
    const value = comment < 0 ? rawValue : rawValue.slice(0, comment);
    if (value.trim() !== value || !/^-(?:[ \t].*)?$/.test(value) || /[:#\[\]{},&*?|<>=!%@`"'\r]/.test(value)) continue;
    const start = match.index! + match[0].length - rawValue.length;
    edits.push({ start, end: start + value.length, replacement: JSON.stringify(value) });
  }
  let repaired = source;
  for (const edit of [...edits].reverse()) repaired = repaired.slice(0, edit.start) + edit.replacement + repaired.slice(edit.end);
  return { source: repaired, originalOffset(offset) {
    let extra = 0;
    for (const edit of edits) {
      const start = edit.start + extra;
      if (offset <= start) break;
      if (offset < start + edit.replacement.length) return edit.start + Math.min(offset - start, edit.end - edit.start);
      extra += edit.replacement.length - (edit.end - edit.start);
    }
    return offset - extra;
  } };
}
function convert(meta: Record<string, unknown>, core: unknown, root: SourceNode): void {
  function walk(node: SourceNode, path: Path) {
    if (node.scalar && path.length) {
      const original = at(meta, path);
      const typed = at(core, path);
      const kind = fieldType(path, meta);
      const plain = node.scalar.style === SCALAR_STYLE.PLAIN;
      let value = original;
      if (kind === 'number' && plain && typeof typed === 'number') value = typed;
      else if (kind === 'unknown' && plain && (typed === null && original === 'null' || typeof typed === 'boolean' && String(typed) === original || typeof typed === 'number' && Number.isFinite(typed) && String(typed) === original)) value = typed;
      const parent = at(meta, path.slice(0, -1)) as Record<string | number, unknown>;
      parent[path.at(-1)!] = value;
    }
    for (const pair of node.pairs ?? []) walk(pair.value, [...path, pair.name]);
    node.items?.forEach((item, i) => walk(item, [...path, i]));
  }
  walk(root, []);
}
export function parseMarkdown(text: string, options?: Pick<LoadOptions, 'maxDepth' | 'maxAliases' | 'maxTotalMergeKeys'>): ParsedMarkdown {
  const opening = /^---(\r?\n)/.exec(text);
  if (!opening) {
    if (/^(?:\uFEFF)?---(?:\r?\n|$)/.test(text)) throw new Error('Unsupported frontmatter');
    return { meta: {}, body: text };
  }
  // Start at the opening line break so an empty envelope is still recognized.
  const closing = /\r?\n---\r?\n/g;
  closing.lastIndex = 3;
  const end = closing.exec(text);
  if (!end) throw new Error('Unterminated frontmatter');
  const raw = text.slice(opening[0].length, end.index);
  // The serializer owns one blank line. Further line breaks belong to the body.
  const body = text.slice(closing.lastIndex).replace(/^\r?\n/, '');
  if (!raw.trim()) return { meta: {}, body };
  let source = raw;
  let offset = (position: number) => position;
  let value: unknown;
  try { value = load(source, { ...options, schema: FAILSAFE_SCHEMA }); }
  catch (error) {
    const repaired = repairDash(raw);
    if (repaired.source === raw) throw error;
    source = repaired.source; offset = repaired.originalOffset;
    value = load(source, { ...options, schema: FAILSAFE_SCHEMA });
  }
  const meta = value ?? {};
  if (typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Knowledge frontmatter must be a mapping');
  const record = meta as Record<string, unknown>;
  const tree = sourceTree(source, options);
  const core = load(source, { ...options, schema: CORE_SCHEMA });
  convert(record, core, tree);
  const saved = lossyScalars(tree, source, record, core).map((scalar) => ({ ...scalar, start: offset(scalar.start), end: offset(scalar.end) }));
  Object.defineProperty(record, SOURCE, { enumerable: true, value: { yaml: raw, scalars: saved, eol: opening[1] } satisfies SourceState });
  return { meta: record, body };
}
export function serializeMarkdown(meta: Record<string, unknown>, body: string): string {
  let frontmatter = dump(meta, { lineWidth: -1 }).trimEnd();
  const saved = (meta as Record<symbol, SourceState>)[SOURCE];
  if (saved?.scalars.length) {
    const emitted = sourceTree(frontmatter).pairs ?? [];
    const replacements: { start: number; end: number; text: string }[] = [];
    for (const scalar of saved.scalars) {
      if (meta[scalar.key] !== scalar.value) continue;
      const target = emitted.find((pair) => pair.name === scalar.key)?.value;
      if (target?.scalar) replacements.push({ start: target.start, end: target.end, text: saved.yaml.slice(scalar.start, scalar.end) });
    }
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) frontmatter = frontmatter.slice(0, replacement.start) + replacement.text + frontmatter.slice(replacement.end);
  }
  const eol = markdownLineEnding(meta);
  return ['---', frontmatter.replace(/\n/g, eol), '---', '', body].join(eol);
}

export function markdownLineEnding(meta: object): string {
  return (meta as Record<symbol, SourceState>)[SOURCE]?.eol ?? '\n';
}
