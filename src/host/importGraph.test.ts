// fleet-host runs on plain Node: the graph reachable from cli.ts must not touch
// electron or the desktop's native modules, and may reach only the pure
// src/main modules listed here.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { parse } from 'yaml';

const SRC = resolve(__dirname, '..');
const ROOT = resolve(SRC, '..');
const ENTRIES = [join(SRC, 'host', 'cli.ts'), join(SRC, 'host', 'credMain.ts'), join(SRC, 'host', 'credClientMain.ts'), join(SRC, 'main', 'mcpCore.ts'), join(SRC, 'host', 'hostAutomations.ts')];
// better-sqlite3 resolves to src/host/sqliteStub.ts in the bundle (vite.host.config.ts).
const BARE_ALLOWED = new Set(['ws', 'yaml', 'ulid', 'kysely', 'pg', 'pg-connection-string', '@aws-sdk', '@opentelemetry', 'better-sqlite3']);
const MAIN_ALLOWED = [/^main\/identity\/[^/]+\.ts$/, /^main\/broker\.ts$/, /^main\/claudeArgs\.ts$/, /^main\/vaultScopes\.ts$/, /^preload\/identityTypes\.ts$/,
  /^main\/store\/(kysely|postgres|pgMigrate|storeConfig|passwordProvider|pgSsl|pgScramOnly|sqliteFiles|pgStores|pgVectorSearch|stateSchema|inboxSchema|readSource|pgReadSource|pgQueryIsolation|scram)\.ts$/,
  /^main\/store\/migrations\/(statePg|inboxPg)\.ts$/,
  /^main\/(db|chapters|embedderClient|transcriptIndexCore|asyncCache|contextWindow|pricing|usageAnchors|userPromptText|vectors|mcpCore|mcpLines|clipText|tokenMetrics)\.ts$/,
  /^main\/claims\/searchHits\.ts$/,
  /^main\/publish\/(protocol|scrub)\.ts$/,
  /^main\/mcpContainerBridge\.ts$/, /^main\/remoteUrl\.ts$/,
  /^main\/(loadoutCore|ociCore)\.ts$/,
  /^main\/state\/(attachmentCodec|ingestParse|rawCodec|serialQueue|transcriptPaths)\.ts$/,
  /^main\/inbox\/(inboxDb|inboxCore|inboxService|inboxPolicy|notifyService|notifyStore|notifyPolicy)\.ts$/,
  /^main\/automations\/(automationService|automationStore|proposalService|proposalStore|definition|freshArgv|cron|scheduler|runner|reschedule|template|scriptProtocol|classify)\.ts$/,
  /^preload\/(inboxTypes|captureSettings|federation|sessionOwner|remoteAutomations)\.ts$/];
const SPEC_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g;

function walk(): { files: string[]; bare: Set<string> } {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const stack = [...ENTRIES];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(SPEC_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      // Bare builtins also match inside script text (the container bridge's `require('net')`).
      if (spec.startsWith('node:') || isBuiltin(spec)) continue;
      if (!spec.startsWith('.')) {
        bare.add(spec.split('/')[0]);
        continue;
      }
      const ts = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
      if (!existsSync(ts)) throw new Error(`${relative(SRC, file)} imports missing ${spec}`);
      stack.push(ts);
    }
  }
  return { files: [...seen].map((f) => relative(SRC, f).split('\\').join('/')), bare };
}

describe('fleet-host import graph', () => {
  const { files, bare } = walk();

  it('uses only allowlisted packages (never electron)', () => {
    expect([...bare].filter((b) => !BARE_ALLOWED.has(b))).toEqual([]);
  });

  it('reaches only pure src/main modules', () => {
    const outside = files.filter((f) => !f.startsWith('host/') && !MAIN_ALLOWED.some((re) => re.test(f)));
    expect(outside).toEqual([]);
  });

  it('never ships test fakes', () => {
    expect(files.filter((f) => /test/i.test(f))).toEqual([]);
  });
});

/** `.dockerignore` semantics: the last matching pattern wins, and a pattern also matches everything under a matched directory. */
function dockerIncluded(rules: string, file: string): boolean {
  const toRe = (glob: string): RegExp =>
    new RegExp(
      '^' +
        glob
          .replace(/^\//, '')
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*\/?|\*|\?/g, (m) => (m.startsWith('**') ? '.*' : m === '*' ? '[^/]*' : '[^/]')) +
        '(/.*)?$'
    );
  let included = true;
  for (const line of rules.split('\n').map((l) => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    if (toRe(negated ? line.slice(1) : line).test(file)) included = negated;
  }
  return included;
}

describe('fleet-host build inputs', () => {
  const graph = walk().files.map((f) => `src/${f}`);
  const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

  it('every import-graph file is in the Docker build context', () => {
    const rules = read('.dockerignore');
    expect(graph.filter((f) => !dockerIncluded(rules, f))).toEqual([]);
    expect(dockerIncluded(rules, 'src/host/server.test.ts')).toBe(false);
  });

  const pathGlobs = (file: string, pick: (y: any) => string[]): RegExp[] =>
    pick(parse(read(file))).map((g) => new RegExp('^' + g.replace(/\./g, '\\.').replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*') + '$'));

  it('the embedder crate, reference and weight manifest are in the build context and trigger the image workflows', () => {
    const rules = read('.dockerignore');
    const inputs = [
      'embedder/Cargo.toml', 'embedder/Cargo.lock', 'embedder/build.rs', 'embedder/glibc_compat.c', 'embedder/rust-toolchain.toml',
      'embedder/src/main.rs', 'embedder/scripts/ci-build.sh', 'embedder/scripts/install-zigbuild.sh', 'embedder/scripts/check-glibc.sh',
      'embedder/reference/bge-small-q8.json', 'docker/host/embed-weights.sha256'
    ];
    expect(inputs.filter((f) => !dockerIncluded(rules, f))).toEqual([]);
    expect(dockerIncluded(rules, 'embedder/target/release/fleet-embedder')).toBe(false);
    expect(dockerIncluded(rules, 'embedder/bin/fleet-embedder')).toBe(false);
    const push = pathGlobs('.github/workflows/publish-runner.yml', (y) => y.on.push.paths);
    const pr = pathGlobs('.github/workflows/test-runner-images.yml', (y) => y.on.pull_request.paths);
    expect(inputs.filter((f) => !push.some((re) => re.test(f)) || !pr.some((re) => re.test(f)))).toEqual([]);
  });

  it("the runner image's cred bundle config is in the build context and triggers the image workflows", () => {
    expect(dockerIncluded(read('.dockerignore'), 'vite.cred.config.ts')).toBe(true);
    const push = pathGlobs('.github/workflows/publish-runner.yml', (y) => y.on.push.paths);
    const pr = pathGlobs('.github/workflows/test-runner-images.yml', (y) => y.on.pull_request.paths);
    expect([push.some((re) => re.test('vite.cred.config.ts')), pr.some((re) => re.test('vite.cred.config.ts'))]).toEqual([true, true]);
  });

  it('publishes the host images for amd64 only (D82)', () => {
    const jobs = (parse(read('.github/workflows/publish-runner.yml')) as { jobs: Record<string, { strategy: { matrix: { arch?: string[]; exclude?: Record<string, string>[]; include: Record<string, string>[] } } }> }).jobs;
    const variant = jobs['variant-build'].strategy.matrix;
    const hostArchs = variant.arch!.filter((arch) => !variant.exclude?.some((x) => x.variant === 'host' && x.arch === arch));
    expect(hostArchs).toEqual(['amd64']);
    expect(jobs['devops-host-build'].strategy.matrix.include.map((x) => x.arch)).toEqual(['amd64']);
  });

  it('every import-graph file triggers publish-runner, build-app and test-runner-images', () => {
    const paths = (parse(read('.github/workflows/publish-runner.yml')) as { on: { push: { paths: string[] } } }).on.push.paths;
    const globs = paths.map((g) => new RegExp('^' + g.replace(/\./g, '\\.').replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*') + '$'));
    expect(graph.filter((f) => !globs.some((re) => re.test(f)))).toEqual([]);
    const filter = /grep -qE '([^']+)'/.exec(read('.github/workflows/build-app.yml'))?.[1];
    expect(filter).toBeDefined();
    expect(graph.filter((f) => !new RegExp(filter!).test(f))).toEqual([]);
    const prPaths = (parse(read('.github/workflows/test-runner-images.yml')) as { on: { pull_request: { paths: string[] } } }).on.pull_request.paths;
    const prGlobs = prPaths.map((g) => new RegExp('^' + g.replace(/\./g, '\\.').replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*') + '$'));
    expect(graph.filter((f) => !prGlobs.some((re) => re.test(f)))).toEqual([]);
  });
});
