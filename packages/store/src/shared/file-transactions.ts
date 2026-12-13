import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveServices, serviceScope, type StoreOptions, type ResolvedServices } from '../services.js';
import { isSafePathSegment } from '../path-safety.js';
import {
  isKnowledgeStoreError,
  KnowledgeStoreConflictError,
  KnowledgeStoreCorruptionError,
  KnowledgeStoreUnavailableError,
} from '../errors.js';
import {
  KnowledgeObservationRefusal,
  observeDirectoryChain,
  readObservationFile,
  requireObservationArtifactAbsent,
} from './observation-file.js';

const JOURNAL_VERSION = 1;
/** A bad coordination directory is distinct from a bad store root. */
export class CoordinationDirectoryError extends KnowledgeStoreCorruptionError {
  constructor() {
    super('coordinationDirectory must be a real private directory; where user ownership and Unix permissions are available, it must be owned by the current user and inaccessible to others (for example, mode 0700).');
  }
}
/** Operations that run with `{ erasure: true }` and so prune the folders they empty. */
const ERASURE_OPERATIONS: ReadonlySet<string> = new Set(['purge', 'purgeProposal']);
const JOURNAL_FILE = '.station-knowledge-transaction.json';
/**
 * True when `text` starts the way every journal this engine writes does:
 * JSON.stringify of a Journal, in key order, up to the `entries` array. Strings are
 * checked against what JSON.stringify can emit, so an id or operation name with
 * escaped quotes, newlines or unicode matches at any length, and a file whose header
 * uses an encoding the engine never produces (`\u0074` for `t`, `\/`, a raw newline)
 * is not ours. This is a loop, not a regular expression: a pattern with a repeated
 * group overflows the stack on a multi-megabyte id, and an unreadable classifier would
 * block the whole store.
 */
export function startsLikeJournal(text: string): boolean {
  let at = 0;
  const literal = (value: string): boolean => {
    if (!text.startsWith(value, at)) return false;
    at += value.length;
    return true;
  };
  const string = (): boolean => {
    let highEscape = false; // the previous token was an escaped high surrogate
    while (at < text.length) {
      const code = text.charCodeAt(at);
      if (code === 0x22) {
        at += 1;
        return true;
      }
      if (code < 0x20) return false; // JSON.stringify always escapes controls
      if (code !== 0x5c) {
        at += 1;
        highEscape = false;
        continue;
      }
      const next = text[at + 1];
      if (next !== undefined && '"\\bfnrt'.includes(next)) {
        at += 2;
        highEscape = false;
        continue;
      }
      if (next !== 'u') return false;
      const hex = text.slice(at + 2, at + 6);
      if (!/^[0-9a-f]{4}$/.test(hex)) return false;
      const unit = parseInt(hex, 16);
      // JSON.stringify writes \b \t \n \f \r as short escapes and the rest of the controls as \u00xx.
      const control = unit < 0x20 && ![0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(unit);
      const surrogate = unit >= 0xd800 && unit <= 0xdfff;
      if (!control && !surrogate) return false;
      // Well-formed JSON.stringify escapes only a lone surrogate, never a pair.
      if (unit >= 0xdc00 && highEscape) return false;
      if (unit >= 0xd800 && unit <= 0xdbff && /^\\ud[c-f][0-9a-f]{2}/.test(text.slice(at + 6, at + 12))) return false;
      highEscape = unit >= 0xd800 && unit <= 0xdbff;
      at += 6;
    }
    return false;
  };
  return (
    literal('{"version":1,"transactionId":"') &&
    string() &&
    literal(',"operation":"') &&
    string() &&
    literal(',"phase":"') &&
    (literal('prepared') || literal('committed')) &&
    literal('","entries":[')
  );
}
const LEGACY_LOCK_FILE = '.station-knowledge-mutation';
function knowledgeLockIdentity(
  rootRealpath: string,
  device: number,
  inode: number,
): string {
  return createHash('sha256')
    .update(`${rootRealpath}\0${device}\0${inode}`)
    .digest('hex');
}

/**
 * Separate, zero-write observation port of this owner. Does not construct the
 * mutating coordinator or promise its locked-read atomic visibility. A vanished
 * intervening journal/lock is not proof of committed state: consumers must retain
 * non-atomic/unknown transaction semantics. IDs must be exact, never aliases.
 */
export function observeExactKnowledgeRecordFile(
  root: string,
  coordinationDirectory: string,
  id: string,
  coordinationIdentity: () => (() => void),
) {
  if (
    !isSafePathSegment(id) ||
    id.length > 200 ||
    typeof root !== 'string' ||
    root.length > 4096 ||
    typeof coordinationDirectory !== 'string' ||
    coordinationDirectory.length > 4096
  ) {
    throw new KnowledgeObservationRefusal('unavailable');
  }
  if (typeof coordinationIdentity !== 'function') throw new KnowledgeObservationRefusal('unavailable');
  const recheckIdentity = coordinationIdentity();
  if (typeof recheckIdentity !== 'function') throw new KnowledgeObservationRefusal('unavailable');
  const coordinationRoot = resolve(coordinationDirectory);
  const recheckRoot = observeDirectoryChain(root);
  const rootInfo = lstatSync(root);
  const recheckCoordination = observeDirectoryChain(coordinationRoot, true);
  const lockPath = join(
    coordinationRoot,
    `${knowledgeLockIdentity(root, rootInfo.dev, rootInfo.ino)}.lock`,
  );
  const check = () => {
    // Re-check the captured writer namespace after the host's final authorization.
    recheckIdentity();
    recheckRoot();
    recheckCoordination();
    requireObservationArtifactAbsent(join(root, JOURNAL_FILE));
    requireObservationArtifactAbsent(join(root, LEGACY_LOCK_FILE));
    requireObservationArtifactAbsent(lockPath);
  };
  check();
  const file = readObservationFile(
    join(root, 'records', `${id}.md`),
    256 * 1024,
  );
  const recheck = () => {
    check();
    file?.recheck();
  };
  recheck();
  return { file, recheck };
}

type JournalEntry = {
  path: string;
  before: string | null;
  after: string | null;
};

type Journal = {
  version: typeof JOURNAL_VERSION;
  transactionId: string;
  operation: string;
  phase: 'prepared' | 'committed';
  entries: JournalEntry[];
};

/** The operation name `read` runs under; `inReadOnlyScope` keys off the same constant. */
const READ_OPERATION = 'read-repair';

type TransactionContext = {
  journal: Journal;
  observed: Map<string, string>;
  readLimits: Map<string, number>;
  observedExternal: Map<string, string>;
  observedDirectories: Map<string, string>;
  staged: Map<string, Buffer | null>;
};

export type KnowledgeDirectoryEntry = {
  name: string;
  kind: 'file' | 'directory';
};

export type KnowledgeFileTransactionHooks = {
  afterLockAcquired?: () => void;
  beforeFileReplace?: (path: string) => void;
  afterJournalWrite?: (journal: Readonly<Journal>) => void;
  afterFilePublish?: (path: string) => void;
  afterCommitMarker?: (journal: Readonly<Journal>) => void;
};

export { KnowledgeStoreConflictError, KnowledgeStoreCorruptionError };

function unavailable(error: unknown): KnowledgeStoreUnavailableError {
  return error instanceof KnowledgeStoreUnavailableError
    ? error
    : new KnowledgeStoreUnavailableError({ cause: error });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function digest(value: Buffer | null): string {
  return value === null
    ? 'missing'
    : createHash('sha256').update(value).digest('hex');
}

function isCanonicalBase64(value: string): boolean {
  return Buffer.from(value, 'base64').toString('base64') === value;
}

/**
 * One process-crash-safe publication boundary for a file-backed knowledge root.
 *
 * The journal is published before every target replacement. A prepared journal
 * is rolled back on the next locked read or mutation; a committed journal is
 * only cleanup debris. This deliberately provides atomic visibility to Station
 * callers without pretending several filesystem renames form one OS transaction.
 */
export class KnowledgeFileTransactions {
  private readonly services: ResolvedServices;
  private readonly recheckCoordinationIdentity?: () => void;
  private readonly root: string;
  private readonly journalPath: string;
  private readonly lockPath: string;
  private readonly storage = new AsyncLocalStorage<TransactionContext>();
  private readonly hooks: KnowledgeFileTransactionHooks;
  private readonly rootDevice!: bigint;
  private readonly rootInode!: bigint;
  private readonly rootRealpath!: string;

  constructor(root: string, hooks: KnowledgeFileTransactionHooks = {}, options: Omit<StoreOptions, "storeRoot">) {
    this.services = resolveServices(options);
    this.recheckCoordinationIdentity = this.services.coordinationIdentity();
    this.root = resolve(root);
    this.journalPath = join(this.root, JOURNAL_FILE);
    this.hooks = hooks;
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const rootInfo = lstatSync(this.root, { bigint: true });
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
        throw new KnowledgeStoreCorruptionError(
          'Knowledge store root must be a real directory, not a symlink',
        );
      }
      this.rootDevice = rootInfo.dev;
      this.rootInode = rootInfo.ino;
      this.rootRealpath = realpathSync(this.root);
      // The coordination directory is captured from the injected host services. The
      // root itself may be writable while its parent is intentionally read
      // only, and a stable root identity keeps distinct adjacent roots from
      // sharing a lock name.
      const coordinationRoot = this.services.coordinationDirectory;
      mkdirSync(coordinationRoot, { recursive: true, mode: 0o700 });
      const coordinationInfo = lstatSync(coordinationRoot);
      if (
        !coordinationInfo.isDirectory() ||
        coordinationInfo.isSymbolicLink() ||
        (process.getuid !== undefined &&
          (coordinationInfo.uid !== process.getuid() ||
            (coordinationInfo.mode & 0o077) !== 0))
      ) {
        throw new CoordinationDirectoryError();
      }
      const lockIdentity = knowledgeLockIdentity(
        this.rootRealpath,
        // Keep the existing numeric lock namespace shared with observers and older writers.
        Number(this.rootDevice),
        Number(this.rootInode),
      );
      this.lockPath = join(coordinationRoot, `${lockIdentity}.lock`);
    } catch (error) {
      if (error instanceof KnowledgeStoreCorruptionError) throw error;
      throw unavailable(error);
    }
  }

  /** True inside a `read` (not a write), where persisting a derived-cache repair is optional. */
  inReadOnlyScope(): boolean {
    return this.storage.getStore()?.journal.operation === READ_OPERATION;
  }

  async read<T>(body: () => T | Promise<T>): Promise<T> {
    return this.mutate(READ_OPERATION, body);
  }

  /**
   * `erasure` marks a transaction whose before-images are content that must not
   * outlive it. The prepared journal still holds them, because rollback needs them,
   * but the commit marker drops them, so a journal left behind by a crash after the
   * commit marker holds no erased content.
   */
  async mutate<T>(
    operation: string,
    body: () => T | Promise<T>,
    options: { erasure?: boolean; requireDirectAcknowledgement?: boolean } = {},
  ): Promise<T> {
    if (this.storage.getStore()) {
      // An enclosing mutation has not published yet and cannot issue a receipt.
      if (options.requireDirectAcknowledgement) throw new KnowledgeStoreUnavailableError();
      return body();
    }
    let release: () => void | Promise<void>;
    try {
      this.validateRootIdentity();
      release = await this.services.lock(this.lockPath);
    } catch (error) {
      this.observe(operation, 'unavailable');
      throw error instanceof KnowledgeStoreCorruptionError
        ? error
        : unavailable(error);
    }
    try {
      this.hooks.afterLockAcquired?.();
      this.validateRootIdentity();
      this.recoverLocked();
      const context: TransactionContext = {
        journal: {
          version: JOURNAL_VERSION,
          transactionId: this.services.ids(),
          operation,
          phase: 'prepared',
          entries: [],
        },
        observed: new Map(),
        readLimits: new Map(),
        observedExternal: new Map(),
        observedDirectories: new Map(),
        staged: new Map(),
      };
      let result: T;
      try {
        result = await serviceScope.run(this.services, () => this.storage.run(context, body));
      } catch (error) {
        // The body only stages after-images in memory. No journal or target has
        // been published yet, so a filesystem rollback here could overwrite an
        // external writer that correctly caused the body to fail.
        this.observe(operation, 'rejected');
        throw error;
      }
      let markerPersisted = false;
      try {
        this.verifyReadSet(context);
        if (context.journal.entries.length === 0) return result;
        this.persistJournal(context.journal);
        for (const entry of this.publicationOrder(context.journal.entries)) {
          this.validateRootIdentity();
          const path = join(this.root, entry.path);
          const value = context.staged.get(entry.path) ?? null;
          if (value === null) this.removePublished(path);
          else this.atomicWrite(path, value);
          this.hooks.afterFilePublish?.(path);
        }
        context.journal.phase = 'committed';
        if (options.erasure) {
          // A committed journal is only cleanup debris and is never rolled back.
          for (const entry of context.journal.entries) entry.before = null;
        }
        this.persistJournal(context.journal);
        markerPersisted = true;
        this.hooks.afterCommitMarker?.(context.journal);
        // Prune while the journal still names the files: a crash in between leaves it for recovery to finish.
        if (options.erasure) this.pruneEmptyDirectories(context.journal);
        this.removeJournal();
        this.observe(operation, 'applied');
        return result;
      } catch (error) {
        if (context.journal.phase === 'prepared') {
          this.rollback(context.journal);
          this.removeJournal();
        } else if (options.requireDirectAcknowledgement) {
          // A producer receipt must not be inferred from a post-error readback.
          // Leave the committed journal for the normal recovery path.
          this.observe(operation, 'unavailable');
          throw unavailable(error);
        } else if (this.allEntriesMatch(context.journal, 'after')) {
          // Every authoritative/derived target is published. A lost
          // commit-marker response or cleanup error cannot turn that applied
          // fact into a caller-visible failure that invites a duplicate retry.
          // An erasure is the exception: until the journal is gone it may still
          // hold the erased content, so it must not report success over that.
          if (options.erasure) {
            this.pruneEmptyDirectories(context.journal);
            if (!markerPersisted) {
              try {
                this.removeJournal();
              } catch (cleanup) {
                this.observe(operation, 'unavailable');
                throw unavailable(cleanup);
              }
            }
          }
          this.observe(operation, 'applied-readback');
          return result;
        }
        this.observe(
          operation,
          error instanceof KnowledgeStoreConflictError
            ? 'conflict'
            : 'unavailable',
        );
        throw error instanceof KnowledgeStoreConflictError ||
          error instanceof KnowledgeStoreCorruptionError
          ? error
          : unavailable(error);
      }
    } catch (error) {
      if (isKnowledgeStoreError(error)) throw error;
      throw error;
    } finally {
      try {
        await release();
      } catch {
        // Releasing the coordination artifact is cleanup. It cannot rewrite an
        // already-classified mutation or read outcome.
        this.observe(operation, 'lock-release-unavailable');
      }
    }
  }

  readText(path: string, maxBytes?: number): string | null {
    const buffer = this.readBuffer(path, maxBytes);
    return buffer === null ? null : buffer.toString('utf8');
  }

  /** Exact bytes, tracked in the read set like `readText`. */
  readBytes(path: string, maxBytes?: number): Buffer | null {
    return this.readBuffer(path, maxBytes);
  }

  readExternalText(path: string): string | null {
    const context = this.storage.getStore();
    if (!context) {
      throw new Error('External knowledge reads require an active transaction');
    }
    const absolute = resolve(path);
    const value = this.readExternalPublished(absolute);
    if (!context.observedExternal.has(absolute)) {
      context.observedExternal.set(absolute, digest(value));
    }
    return value === null ? null : value.toString('utf8');
  }

  listFileNames(path: string): string[] {
    return this.listDirectoryEntries(path).map((entry) => entry.name);
  }

  listDirectoryEntries(path: string): KnowledgeDirectoryEntry[] {
    const rel = relative(this.root, resolve(path));
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new KnowledgeStoreCorruptionError(
        `Knowledge directory escapes the store root: ${path}`,
      );
    }
    this.assertNoSymlink(path);
    let entries: KnowledgeDirectoryEntry[];
    try {
      entries = readdirSync(path, { withFileTypes: true })
        .map((entry) => {
          if (entry.isSymbolicLink()) {
            throw new KnowledgeStoreCorruptionError(
              `Knowledge directory contains a symlink: ${join(path, entry.name)}`,
            );
          }
          if (entry.isDirectory()) {
            return { name: entry.name, kind: 'directory' as const };
          }
          if (entry.isFile()) {
            return { name: entry.name, kind: 'file' as const };
          }
          throw new KnowledgeStoreCorruptionError(
            `Knowledge directory contains an unsupported entry: ${join(path, entry.name)}`,
          );
        })
        .sort((left, right) => left.name.localeCompare(right.name));
    } catch (error) {
      if (isMissing(error)) entries = [];
      else if (error instanceof KnowledgeStoreCorruptionError) throw error;
      else throw unavailable(error);
    }
    const context = this.storage.getStore();
    if (context && !context.observedDirectories.has(rel)) {
      context.observedDirectories.set(rel, JSON.stringify(entries));
    }
    return entries;
  }

  writeText(path: string, value: string): void {
    this.writeBuffer(path, Buffer.from(value, 'utf8'));
  }

  /** Exact bytes, staged and published like `writeText`. */
  writeBytes(path: string, value: Buffer): void {
    this.writeBuffer(path, Buffer.from(value));
  }

  remove(path: string): void {
    this.writeBuffer(path, null);
  }

  move(source: string, target: string): void {
    const content = this.readBuffer(source);
    if (content === null) return;
    // Publish the destination before removing the source. The published journal
    // can restore either side if the process stops between these two steps.
    this.writeBuffer(target, content);
    this.writeBuffer(source, null);
  }

  private relativePath(path: string): string {
    const absolute = resolve(path);
    const rel = relative(this.root, absolute);
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      rel === JOURNAL_FILE ||
      rel === LEGACY_LOCK_FILE
    ) {
      throw new KnowledgeStoreCorruptionError(
        `Knowledge transaction path escapes or targets internal state: ${path}`,
      );
    }
    return rel;
  }

  /**
   * Canonicalizes a retained journal path with the host's native path rules.
   * In particular, POSIX `\\` is a valid literal filename character, not a
   * second path separator. Replacing separators here would make a durable
   * journal unrecoverable after a crash for a legitimate filename.
   */
  private canonicalJournalPath(path: string): string {
    return this.relativePath(join(this.root, path));
  }

  private readBuffer(path: string, maxBytes?: number): Buffer | null {
    const rel = this.relativePath(path);
    const context = this.storage.getStore();
    if (maxBytes !== undefined) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
        throw new KnowledgeStoreCorruptionError('Invalid knowledge read bound');
      context?.readLimits.set(
        rel,
        Math.min(maxBytes, context.readLimits.get(rel) ?? maxBytes),
      );
    }
    const limit = context?.readLimits.get(rel) ?? maxBytes;
    if (context?.staged.has(rel)) {
      const value = context.staged.get(rel) ?? null;
      if (limit !== undefined && value && value.byteLength > limit)
        throw new KnowledgeStoreCorruptionError(
          'Knowledge read exceeds its bound',
        );
      return value;
    }
    const value = this.readPublished(path, limit);
    if (context && !context.observed.has(rel)) {
      context.observed.set(rel, digest(value));
    }
    return value;
  }

  private readPublished(path: string, maxBytes?: number): Buffer | null {
    this.assertNoSymlink(path);
    let descriptor: number | undefined;
    try {
      if (maxBytes !== undefined) {
        descriptor = openSync(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const info = fstatSync(descriptor);
        if (!info.isFile() || info.size > maxBytes)
          throw new KnowledgeStoreCorruptionError(
            'Knowledge read exceeds its bound or is not a regular file',
          );
        const bytes = Buffer.alloc(info.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = readSync(
            descriptor,
            bytes,
            length,
            bytes.length - length,
            null,
          );
          if (count === 0) return bytes.subarray(0, length);
          length += count;
        }
        throw new KnowledgeStoreCorruptionError(
          'Knowledge file grew during a bounded read',
        );
      }
      return readFileSync(path);
    } catch (error) {
      if (isMissing(error)) return null;
      if (error instanceof KnowledgeStoreCorruptionError) throw error;
      throw unavailable(error);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  private readExternalPublished(path: string): Buffer | null {
    try {
      return readFileSync(path);
    } catch (error) {
      if (isMissing(error)) return null;
      throw unavailable(error);
    }
  }

  private writeBuffer(path: string, value: Buffer | null): void {
    const context = this.storage.getStore();
    if (!context) {
      throw new Error(
        'Knowledge file publication requires an active transaction',
      );
    }
    const rel = this.relativePath(path);
    const current = this.readBuffer(path);
    let entry = context.journal.entries.find(
      (candidate) => candidate.path === rel,
    );
    if (entry) {
      entry.after = value?.toString('base64') ?? null;
    } else {
      const observed = context.observed.get(rel);
      if (observed !== undefined && observed !== digest(current)) {
        throw new KnowledgeStoreConflictError(rel);
      }
      entry = {
        path: rel,
        before: current?.toString('base64') ?? null,
        after: value?.toString('base64') ?? null,
      };
      context.journal.entries.push(entry);
    }
    context.staged.set(rel, value);
    context.observed.set(rel, digest(value));
  }

  private verifyReadSet(context: TransactionContext): void {
    const stagedPaths = new Set(
      context.journal.entries.map((entry) => entry.path),
    );
    for (const entry of context.journal.entries) {
      const path = join(this.root, entry.path);
      const before =
        entry.before === null ? null : Buffer.from(entry.before, 'base64');
      if (
        digest(this.readPublished(path, context.readLimits.get(entry.path))) !==
        digest(before)
      ) {
        throw new KnowledgeStoreConflictError(entry.path);
      }
    }
    for (const [rel, expected] of context.observed) {
      if (stagedPaths.has(rel)) continue;
      if (
        digest(
          this.readPublished(join(this.root, rel), context.readLimits.get(rel)),
        ) !== expected
      ) {
        throw new KnowledgeStoreConflictError(rel);
      }
    }
    for (const [rel, expected] of context.observedDirectories) {
      const path = join(this.root, rel);
      let current: KnowledgeDirectoryEntry[];
      try {
        current = readdirSync(path, { withFileTypes: true })
          .map((entry) => {
            if (entry.isSymbolicLink()) {
              throw new KnowledgeStoreCorruptionError(
                `Knowledge directory contains a symlink: ${join(path, entry.name)}`,
              );
            }
            if (entry.isDirectory()) {
              return { name: entry.name, kind: 'directory' as const };
            }
            if (entry.isFile()) {
              return { name: entry.name, kind: 'file' as const };
            }
            throw new KnowledgeStoreCorruptionError(
              `Knowledge directory contains an unsupported entry: ${join(path, entry.name)}`,
            );
          })
          .sort((left, right) => left.name.localeCompare(right.name));
      } catch (error) {
        if (isMissing(error)) current = [];
        else if (error instanceof KnowledgeStoreCorruptionError) throw error;
        else throw unavailable(error);
      }
      if (JSON.stringify(current) !== expected) {
        throw new KnowledgeStoreConflictError(rel || '.');
      }
    }
    for (const [path, expected] of context.observedExternal) {
      if (digest(this.readExternalPublished(path)) !== expected) {
        throw new KnowledgeStoreConflictError(path);
      }
    }
  }

  private publicationOrder(entries: JournalEntry[]): JournalEntry[] {
    const isMetadata = (path: string) =>
      path === 'metadata.json' ||
      path === 'graph-index.json' ||
      path === 'alias-index.json' ||
      path === 'path-index.json';
    return [...entries].sort((left, right) => {
      const rank = (entry: JournalEntry) => {
        if (entry.after === null) return 2;
        return isMetadata(entry.path) ? 1 : 0;
      };
      return rank(left) - rank(right);
    });
  }

  /**
   * A crash inside the journal's own atomic write leaves `.<id>.tmp` at the root,
   * possibly cut short, holding the before-images the journal would. This engine
   * writes a journal as `{"version":1,"transactionId":...,"operation":...,"phase":
   * ...,"entries":[`, so a root `.tmp` file that starts that way is ours. A file
   * that does not is not touched. We hold the store lock, so no live writer owns
   * it. A failure to remove one is an error, not a skip: it may hold erased content.
   */
  private removeOrphanJournalTemporaries(): void {
    let names: string[];
    try {
      names = readdirSync(this.root, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^\..+\.tmp$/.test(entry.name))
        .map((entry) => entry.name);
    } catch (error) {
      if (isMissing(error)) return;
      throw unavailable(error);
    }
    for (const name of names) {
      const path = join(this.root, name);
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch {
        continue; // unreadable or already gone: nothing we can classify
      }
      if (startsLikeJournal(text)) {
        try {
          this.removePublished(path);
        } catch (error) {
          throw unavailable(error);
        }
      }
    }
  }

  /** Best effort, after an erasure: a removed note must not leave its folder names behind. */
  private pruneEmptyDirectories(journal: Journal): void {
    for (const entry of journal.entries) {
      if (entry.after !== null) continue;
      let directory = dirname(join(this.root, entry.path));
      while (directory !== this.root && directory.startsWith(this.root + sep)) {
        try {
          // An ancestor swapped for a symlink since publication must not redirect this.
          this.assertNoSymlink(directory);
          if (!lstatSync(directory).isDirectory()) break;
          rmdirSync(directory);
        } catch (error) {
          // A folder that is already gone was removed by an interrupted earlier pass: carry on to its
          // parent, which may still be empty. Anything else (not empty, not ours to touch) ends the walk.
          if (!isMissing(error)) break;
        }
        directory = dirname(directory);
      }
    }
  }

  private recoverLocked(): void {
    this.removeOrphanJournalTemporaries();
    const journal = this.loadJournal();
    if (!journal) return;
    let applied = true;
    if (journal.phase === 'prepared') {
      if (this.allEntriesMatch(journal, 'after')) {
        // Crash after the final publish but before/during the commit marker.
        // The complete after-image is the exact applied fact.
        this.observe(journal.operation, 'commit-readback');
      } else {
        this.rollback(journal);
        this.observe(journal.operation, 'recovered');
        applied = false;
      }
    } else {
      this.observe(journal.operation, 'commit-cleanup');
    }
    // An erasure that crashed before its own cleanup still owes it: a removed note must not leave its
    // folder names behind (they can be the erased title or category). Done while the journal still
    // names the files, so a crash during the cleanup is finished by the next recovery.
    if (applied && ERASURE_OPERATIONS.has(journal.operation)) this.pruneEmptyDirectories(journal);
    this.removeJournal();
  }

  private allEntriesMatch(journal: Journal, side: 'before' | 'after'): boolean {
    return journal.entries.every((entry) => {
      const encoded = entry[side];
      const expected = encoded === null ? null : Buffer.from(encoded, 'base64');
      return (
        digest(this.readPublished(join(this.root, entry.path))) ===
        digest(expected)
      );
    });
  }

  private observe(operation: string, outcome: string): void {
    try {
      this.services.transactionObserver?.(operation, outcome);
    } catch {
      // Telemetry is an observer, never storage authority.
    }
  }

  private rollback(journal: Journal): void {
    this.validateRootIdentity();
    for (const entry of [...journal.entries].reverse()) {
      const path = join(this.root, entry.path);
      const current = this.readPublished(path);
      const before =
        entry.before === null ? null : Buffer.from(entry.before, 'base64');
      const after =
        entry.after === null ? null : Buffer.from(entry.after, 'base64');
      if (digest(current) === digest(before)) continue;
      if (digest(current) !== digest(after)) {
        throw new KnowledgeStoreConflictError(entry.path);
      }
      if (before === null) this.removePublished(path);
      else this.atomicWrite(path, before);
    }
  }

  private loadJournal(): Journal | null {
    let raw: string;
    try {
      raw = readFileSync(this.journalPath, 'utf8');
    } catch (error) {
      if (isMissing(error)) return null;
      throw unavailable(error);
    }
    try {
      const value = JSON.parse(raw) as Partial<Journal>;
      if (
        value.version !== JOURNAL_VERSION ||
        typeof value.transactionId !== 'string' ||
        typeof value.operation !== 'string' ||
        (value.phase !== 'prepared' && value.phase !== 'committed') ||
        !Array.isArray(value.entries) ||
        value.entries.some(
          (entry) =>
            !entry ||
            typeof entry.path !== 'string' ||
            (entry.before !== null &&
              (typeof entry.before !== 'string' ||
                !isCanonicalBase64(entry.before))) ||
            (entry.after !== null &&
              (typeof entry.after !== 'string' ||
                !isCanonicalBase64(entry.after))),
        )
      ) {
        throw new Error('unexpected journal shape');
      }
      const paths = new Set<string>();
      for (const entry of value.entries) {
        const canonical = this.canonicalJournalPath(entry.path);
        if (canonical !== entry.path) {
          throw new Error('non-canonical journal path');
        }
        if (paths.has(canonical)) throw new Error('duplicate journal path');
        paths.add(canonical);
      }
      return value as Journal;
    } catch (error) {
      throw new KnowledgeStoreCorruptionError(
        'Knowledge transaction journal is corrupt; refusing to read or mutate the store',
        { cause: error },
      );
    }
  }

  private persistJournal(journal: Journal): void {
    this.atomicWrite(
      this.journalPath,
      Buffer.from(`${JSON.stringify(journal)}\n`, 'utf8'),
    );
    this.hooks.afterJournalWrite?.(journal);
  }

  private removeJournal(): void {
    this.removePublished(this.journalPath);
  }

  private atomicWrite(path: string, value: Buffer): void {
    const directory = dirname(path);
    this.assertNoSymlink(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.assertNoSymlink(path);
    const temporary = join(directory, `.${this.services.ids()}.tmp`);
    let descriptor: number | undefined;
    try {
      descriptor = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      writeFileSync(descriptor, value);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      this.hooks.beforeFileReplace?.(path);
      this.validateRootIdentity();
      renameSync(temporary, path);
      syncDirectory(directory);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      try {
        this.validateRootIdentity();
        rmSync(temporary, { force: true });
      } catch {
        // If the composed root identity changed, never follow the replacement
        // path merely to clean a temporary in the old directory.
      }
    }
  }

  private removePublished(path: string): void {
    this.assertNoSymlink(path);
    try {
      this.hooks.beforeFileReplace?.(path);
      this.validateRootIdentity();
      unlinkSync(path);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    syncDirectory(dirname(path));
  }

  private assertNoSymlink(path: string): void {
    const rel = relative(this.root, resolve(path));
    const parts = rel.split(sep).filter(Boolean);
    let current = this.root;
    for (const part of parts) {
      current = join(current, part);
      try {
        if (lstatSync(current).isSymbolicLink()) {
          throw new KnowledgeStoreCorruptionError(
            `Knowledge store path contains a symlink: ${current}`,
          );
        }
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
    }
  }

  private validateRootIdentity(): void {
    this.recheckCoordinationIdentity?.();
    try {
      const current = lstatSync(this.root, { bigint: true });
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== this.rootDevice ||
        current.ino !== this.rootInode ||
        realpathSync(this.root) !== this.rootRealpath
      ) {
        throw new KnowledgeStoreCorruptionError(
          'Knowledge store root identity changed after composition',
        );
      }
    } catch (error) {
      if (error instanceof KnowledgeStoreCorruptionError) throw error;
      throw new KnowledgeStoreUnavailableError({ cause: error });
    }
  }
}

// Node cannot flush directory handles on Windows. Skip only this operation,
// never a file flush or a failed POSIX directory open, sync or close.
function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Atomically create the identity marker when scaffolding a new root. */
export function scaffoldNewRootIdentity(root: string): void {
  const temporary = join(root, `.corpus-root-id-${randomBytes(16).toString('hex')}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, randomBytes(32).toString('hex')); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(temporary, join(root, '.corpus-root-id')); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    syncDirectory(root);
  }
}

/** Finish a scaffold interrupted after linking a fully fsynced marker. */
export function settleScaffoldMarker(root: string): void {
  const marker = join(root, '.corpus-root-id');
  let markerInfo;
  try { markerInfo = lstatSync(marker); } catch (error) { if (isMissing(error)) return; throw error; }
  if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || markerInfo.nlink !== 2) return;
  for (const name of readdirSync(root)) {
    if (!/^\.corpus-root-id-[a-f0-9]{32}\.tmp$/.test(name)) continue;
    const temporary = join(root, name);
    let fd: number;
    try {
      const entry = lstatSync(temporary);
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      fd = openSync(temporary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      // A lookalike may be a symlink, socket, inaccessible or concurrently removed.
      // It is not authority to delete; keep looking for the marker's actual twin.
      continue;
    }
    try {
      const info = fstatSync(fd, { bigint: true });
      const current = lstatSync(marker, { bigint: true });
      const entry = lstatSync(temporary, { bigint: true });
      if (!info.isFile() || info.size !== 64n || info.nlink !== 2n ||
          (process.platform !== 'win32' && (info.mode & 0o777n) !== 0o600n) ||
          (process.getuid !== undefined && info.uid !== BigInt(process.getuid())) ||
          info.dev !== current.dev || info.ino !== current.ino || current.nlink !== 2n ||
          entry.dev !== info.dev || entry.ino !== info.ino ||
          !/^[a-f0-9]{64}$/.test(readFileSync(fd, 'utf8'))) continue;
      unlinkSync(temporary);
    } catch (error) { if (!isMissing(error)) throw error; else continue; }
    finally { closeSync(fd); }
    syncDirectory(root);
    return;
  }
}
