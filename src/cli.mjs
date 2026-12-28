import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DocsKitError, EXIT_OK, EXIT_USAGE, UsageError } from './errors.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const HELP = `Corpus ${VERSION}: check, build, locate, and retrieve source-bound docs over MCP

Usage: corpus <command> [options]

Commands:
  check   Run the docs gates: manifest, purpose, links, reachability, topics,
          redirects, paths, builtOn, covers, decisions (when declared), and with
          --base freshness and the ADR freeze
            --root <dir>        repository root (default: .)
            --base <git-ref>    also check freshness against the changes in <git-ref>...HEAD
            --advisory          report stale documents as warnings and exit 0
            --only <gates>      run only these comma-separated gates (and the manifest);
                                a selected gate that cannot run is a usage error
            --json              print the result as one JSON object on stdout
  build   Run check (without freshness), render the site, write docs-bundle.json,
          and verify every internal link of the generated site
            --root <dir>        repository root (default: .)
            --out <dir>         output directory, replaced on each build (default: dist-pages)
            --offline           local pages with an outline and no automatic network loads
            --offline-mermaid <file>  use a verified local runtime with --offline
            --base-url <url>    published site URL (default: https://kontourai.github.io/<product>/)
  locate  Locate a quote in source-bound docs
            --root <dir>        repository root (default: .)
            --quote <text>      passage to locate
            --source <path>     optionally restrict to one document
  mcp     Serve docs bundles over stdio to MCP clients; at most one source
            --repo <dir>        build one bundle in memory from a checkout
            --workspace <dir>   serve every immediate subdirectory that has corpus.json
            --hub <url>         fetch <url>/products.json and each bundle (default: https://kontourai.github.io/)
            --bundle <file>     serve a prebuilt docs-bundle.json as is; repeat for more products
  hub     Build the organization hub page from products.json
            --products <file>   product list (default: products.json)
            --out <dir>         output directory (default: dist-hub)
  decisions check   Run only the decisions gates (records, index, and with --base
                    the ADR freeze); needs a "decisions" block in corpus.json
            --root <dir>        repository root (default: .)
            --base <git-ref>    also refuse files added under decisions.adr.dir since <git-ref>
  decisions index   Write the decisions index file, and nothing else
            --root <dir>        repository root (default: .)
  content impact   Map changed files to related content, including GitHub file URLs
            --manifest <file>   relationship/review manifest (default: corpus-content.json)
            --root <dir>        repository root (default: .)
            --base <git-ref>    committed changes from the merge base
            --changed-file <path>  explicit changed file; repeat instead of --base
  content check    Check reviewed input/output bytes, resolving GitHub refs once per run
            --manifest <file>   review manifest (default: corpus-content.json)
            --root <dir>        repository root (default: .)
            --checkout <owner/repo=dir>  optional local working bytes; repeat for more repos
  init    Scaffold a v2 corpus.json from README.md and docs/**/*.md; never overwrites a
          corpus.json, and refuses while a retired v1 docs-kit.json is present
            --root <dir>        repository root (default: .)

Options:
  -h, --help       show this help
  -v, --version    print the version

Exit codes: 0 ok, 1 gate failure, 2 usage or configuration error.
Manifest reference: https://github.com/kontourai/corpus#manifest-reference`;

const COMMAND_OPTIONS = {
  check: { root: { type: 'string' }, base: { type: 'string' }, advisory: { type: 'boolean' }, only: { type: 'string' }, json: { type: 'boolean' } },
  build: { offline: { type: 'boolean' }, 'offline-mermaid': { type: 'string' }, root: { type: 'string' }, out: { type: 'string' }, 'base-url': { type: 'string' } },
  locate: { root: { type: 'string' }, quote: { type: 'string' }, source: { type: 'string' } },
  mcp: { repo: { type: 'string' }, workspace: { type: 'string' }, hub: { type: 'string' }, bundle: { type: 'string', multiple: true } },
  hub: { products: { type: 'string' }, out: { type: 'string' } },
  init: { root: { type: 'string' } },
  'decisions check': { root: { type: 'string' }, base: { type: 'string' } },
  'decisions index': { root: { type: 'string' } },
  'content impact': { root: { type: 'string' }, manifest: { type: 'string' }, base: { type: 'string' }, 'changed-file': { type: 'string', multiple: true } },
  'content check': { root: { type: 'string' }, manifest: { type: 'string' }, checkout: { type: 'string', multiple: true } },
};
const DECISIONS_SUBCOMMANDS = ['check', 'index'];

function parse(command, args) {
  try {
    return parseArgs({
      args,
      options: { ...COMMAND_OPTIONS[command], help: { type: 'boolean', short: 'h' } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    throw new UsageError(`${command}: ${error.message}`);
  }
}

function requireValue(values, name) {
  // A `multiple` option parses to an array; every occurrence needs a value.
  if ([values[name] ?? []].flat().some((value) => value.trim() === '')) throw new UsageError(`--${name} needs a value`);
}

/** `check --json` when the run did not reach a gate result: a usage or configuration error, or a crash. */
function checkErrorJson(message, exitCode, { base, advisory, only }) {
  return { schemaVersion: 1, tool: 'corpus', command: 'check', verdict: 'fail', exitCode, base, advisory, only, error: message };
}

/** Run the CLI and return the exit code. Output goes to stdout; diagnostics to stderr. */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const say = (text) => stdout.write(`${text}\n`);
  const warn = (text) => stderr.write(`${text}\n`);
  let args = argv;
  // `npx -y github:kontourai/corpus#<sha> corpus <cmd>` runs this bin with
  // "docs-kit" as its first argument, so tolerate one leading program name.
  if (args[0] === 'docs-kit' || args[0] === 'corpus') args = args.slice(1);
  let [command, ...rest] = args;

  if (command === undefined) {
    warn(HELP);
    return EXIT_USAGE;
  }
  if (command === '-h' || command === '--help' || command === 'help') {
    say(HELP);
    return EXIT_OK;
  }
  if (command === '-v' || command === '--version') {
    say(VERSION);
    return EXIT_OK;
  }

  // `check --json`: stdout must hold one JSON object on every exit, so any
  // failure before or outside the gates is printed as a fail object too.
  const jsonCheck = command === 'check' && rest.includes('--json');
  const checkRun = { base: null, advisory: false, only: null };
  try {
    if (command === 'decisions' || command === 'content') {
      const [sub, ...subArgs] = rest;
      if (sub === '-h' || sub === '--help') {
        say(HELP);
        return EXIT_OK;
      }
      const choices = command === 'content' ? ['check', 'impact'] : DECISIONS_SUBCOMMANDS;
      if (!choices.includes(sub))
        throw new UsageError(`${command} needs a subcommand: ${choices.join(' or ')}${sub === undefined ? '' : ` (got "${sub}")`}`);
      command = `${command} ${sub}`;
      rest = subArgs;
    }
    if (!Object.hasOwn(COMMAND_OPTIONS, command)) throw new UsageError(`unknown command "${command}"\n\n${HELP}`);
    const values = parse(command, rest);
    if (values.help) {
      if (jsonCheck) throw new UsageError('--help prints text and cannot be combined with --json; run "corpus check --help"');
      say(HELP);
      return EXIT_OK;
    }
    for (const name of Object.keys(COMMAND_OPTIONS[command])) if (COMMAND_OPTIONS[command][name].type === 'string') requireValue(values, name);
    const root = path.resolve(values.root ?? '.');

    switch (command) {
      case 'content check':
      case 'content impact': {
        const { runContent } = await import('./content.mjs');
        const result = await runContent({ root, manifest: values.manifest, mode: command.split(' ')[1], base: values.base, changed: values['changed-file'], checkouts: values.checkout });
        say(JSON.stringify(result, null, 2));
        return result.exitCode;
      }
      case 'check': {
        const { runChecks, formatCheckReport, parseOnly, checkReportJson } = await import('./check.mjs');
        checkRun.base = values.base ?? null;
        checkRun.advisory = Boolean(values.advisory);
        if (values.advisory && values.base === undefined) throw new UsageError('--advisory only applies to the freshness gate; pass --base <git-ref>');
        if (values.only !== undefined) checkRun.only = parseOnly(values.only);
        const result = runChecks({ root, ...checkRun });
        if (values.json) say(JSON.stringify(checkReportJson(result, checkRun), null, 2));
        else (result.exitCode === EXIT_OK ? say : warn)(formatCheckReport(result, root));
        return result.exitCode;
      }
      case 'build': {
        const { runBuild } = await import('./build.mjs');
        const result = runBuild({ root, out: path.resolve(values.out ?? 'dist-pages'), baseUrl: values['base-url'], offline: values.offline, offlineMermaid: values['offline-mermaid'] });
        (result.exitCode === EXIT_OK ? say : warn)(result.report);
        return result.exitCode;
      }
      case 'locate': {
        if (!values.quote) throw new UsageError('locate requires --quote <text>');
        const { bundleFromCheckout } = await import('./bundle.mjs');
        const { locateInBundle } = await import('./locate.mjs');
        const result = locateInBundle(bundleFromCheckout(root), values.quote, { source: values.source });
        say(JSON.stringify(result, null, 2));
        return result.error ? 1 : EXIT_OK;
      }
      case 'mcp': {
        const { runMcp } = await import('./mcp.mjs');
        await runMcp({ repo: values.repo, workspace: values.workspace, hub: values.hub, bundle: values.bundle });
        return EXIT_OK;
      }
      case 'hub': {
        const { runHub } = await import('./hub.mjs');
        say(runHub({ products: path.resolve(values.products ?? 'products.json'), out: path.resolve(values.out ?? 'dist-hub') }));
        return EXIT_OK;
      }
      case 'decisions check': {
        const { runDecisionChecks, formatCheckReport } = await import('./check.mjs');
        const result = runDecisionChecks({ root, base: values.base ?? null });
        (result.exitCode === EXIT_OK ? say : warn)(formatCheckReport(result, root, { title: 'corpus decisions check' }));
        return result.exitCode;
      }
      case 'decisions index': {
        const { loadManifest, manifestFile } = await import('./manifest.mjs');
        const { writeDecisionIndex } = await import('./decisions.mjs');
        // A documents entry for the index may name the file this command is about to create.
        const manifest = loadManifest(root, { allowMissingDecisionIndex: true });
        if (!manifest.decisions)
          throw new UsageError(`${manifestFile(root)} has no "decisions" block; add "decisions": {} to enable the decisions gate`);
        say(writeDecisionIndex(root, manifest.decisions));
        return EXIT_OK;
      }
      case 'init': {
        const { runInit } = await import('./init.mjs');
        say(runInit({ root }));
        return EXIT_OK;
      }
    }
  } catch (error) {
    const known = error instanceof DocsKitError;
    // Not a gate result: never let an unexpected crash read as "docs failed" (1).
    const exitCode = known ? error.exitCode : EXIT_USAGE;
    if (jsonCheck) say(JSON.stringify(checkErrorJson(known ? error.message : `internal error: ${error?.message ?? error}`, exitCode, checkRun), null, 2));
    warn(known ? `docs-kit: ${error.message}` : `docs-kit: internal error: ${error?.stack ?? error}`);
    return exitCode;
  }
  return EXIT_USAGE;
}
