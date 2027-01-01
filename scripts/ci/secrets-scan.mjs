#!/usr/bin/env node
// Full-history secret scan for the local gate (shadow-devkit docs/standards/ci-local-gate.md section 2).
// Copy this file unchanged to scripts/ci/secrets-scan.mjs and list it in config/local-ci.json:
//   ["node", "scripts/ci/secrets-scan.mjs", "git", "--no-banner", "--redact",
//    "--log-opts=--exclude=refs/t3/orchestration-v2/checkpoints/* --all --full-history --diff-filter=tuxdb --diff-merges=remerge", "."]
// The arguments after the script are gitleaks arguments.
//
// Why a wrapper: gitleaks 8.30.1 keeps exit code 0 when git fails while producing the history. A line git prints
// to stderr (e.g. a partial clone that cannot fetch an object a remerge needs) is only logged as `ERR [git] ...`,
// and a git process that dies without output (killed) is only logged at debug level as "command aborted"; a killed
// `git log` reports "0 commits scanned, no leaks found". This wrapper runs gitleaks with debug logging, never shows
// a debug record (they can contain file content), shows only gitleaks' summary lines, warnings and errors, and marks the
// scan incomplete when either sign appears: exit 0 becomes 2, a non-zero exit (e.g. 1 for leaks) is kept.
// It accepts only gitleaks versions whose log format and behaviour were verified, so a new version cannot quietly
// turn the detection off.
//
// Incremental mode (gate form only): a commit's patch, including its remerge diff, never changes, so once every commit
// reachable from a set of tips passed a scan with the same rules, only commits outside that set need scanning. After a
// passing scan the wrapper records the tips it scanned in <git-common-dir>/secrets-scan/history.json; the next scan
// passes git the current tips plus `--not <recorded tips>`. The record only applies when the gitleaks and git versions,
// the arguments, .gitleaks.toml, .gitleaksignore and git's diff settings and attributes are unchanged, and when it is younger than INCREMENTAL_MAX_AGE_HOURS
// counted from the last full scan; otherwise the scan covers the full history again. Anything the key cannot describe
// (GITLEAKS_* variables, `[extend] path` in .gitleaks.toml, grafts, refs/replace/, GIT_GRAFT_FILE and friends, a tip
// list longer than MAX_LOG_OPTS_BYTES) turns the incremental mode off for that run. Delete the file (or set
// SECRETS_SCAN_FULL=1 when running the wrapper directly) to force a full scan. When the tips cannot be resolved
// (not a git repository, git error) the wrapper scans every ref as configured and records nothing. A shallow clone fails.
//
// Partial clones (`blob:none`): a remerge diff computes merge results in memory, and git takes the ids of those results
// for objects it has to download ("upload-pack: not our ref <id>", although no commit refers to <id>). Ignoring that
// output is not safe: once git has written one line to stderr, gitleaks 8.30.1 returns without waiting for the patches it
// has not read yet. So for a partial clone the wrapper first proves that every object reachable from the tips is present
// (downloading the absent ones in one batch), then lets gitleaks read the history through a temporary git directory that
// borrows this repository's objects but has no promisor remote. Nothing is exempted: an object that is really absent
// still makes git fail there, and the scan is incomplete.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// `--exclude=refs/t3/orchestration-v2/checkpoints/*` leaves out T3 Code's checkpoint refs. Each one snapshots the whole
// working tree as a child of the real commit, so untracked local reports are added again in every checkpoint
// (shadow-size 2026-12-02: 62 checkpoints in one day, about 1 GB of patch, scan 8 s -> 1587 s). Branches, tags and
// remote-tracking refs are still in --all. This assumes the checkpoint refs stay local: a mirror push or a push refspec
// that covers refs/t3/ would publish commits this scan skips, so recheck the scan range before configuring one.
export const MERGE_LOG_OPTS = '--exclude=refs/t3/orchestration-v2/checkpoints/* --all --full-history --diff-filter=tuxdb --diff-merges=remerge';
// What git is really given. The canonical value keeps gitleaks' default filter, whose `t` leaves out type changes: a
// symbolic link replaced by a regular file is never scanned, whatever the file holds. Lower-case letters exclude.
const SCAN_LOG_OPTS = MERGE_LOG_OPTS.replace('--diff-filter=tuxdb', '--diff-filter=uxdb');
export const SUPPORTED_GITLEAKS = ['8.30.1'];
export const INCOMPLETE_EXIT = 2;
export const INCREMENTAL_MAX_AGE_HOURS = 168;
export const HISTORY_FILE = path.join('secrets-scan', 'history.json');
const CHECKPOINT_REFS = 'refs/t3/orchestration-v2/checkpoints/*';
// 2: type changes are scanned; a record made before says nothing about them.
const HISTORY_SCHEMA = 2;
// zerolog console records: "6:30PM DBG message ...". Lines without the prefix continue the record. Records logged
// before gitleaks applies --no-color (while it loads its config) still carry ANSI colour codes, so they are stripped
// before matching.
const RECORD = /^\d{1,2}:\d{2}[AP]M (TRC|DBG|INF|WRN|ERR|FTL) /;
// Built from the code point: a control character in a regex literal trips ESLint's no-control-regex in the repositories
// that copy this file.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

// The closed gitleaks grammar of the local gate, shared with `devkit check` (src/checks/secrets-scan.mjs). A full-history
// scan of the repository root with the root .gitleaks.toml and the default leak exit code; anything that could narrow
// the scan, change its target or exit code, or skip it (--staged, --enable-rule, --baseline-path, --exit-code, --help,
// another --source or --config, any other --log-opts) is not recognised. --max-target-megabytes is syntax only here:
// `devkit check` additionally requires the size guard when N > 0.
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const OUTPUT_FLAGS = new Set(['--no-banner', '--no-color', '--verbose', '-v']);
const OUTPUT_OPTIONS = new Set(['--log-level', '-l', '--report-format', '-f', '--report-path', '-r', '--report-template']);
const ROOT = new Set(['.', './']);
const PINNED = {
  '--config': new Set(['.gitleaks.toml', './.gitleaks.toml']), '-c': new Set(['.gitleaks.toml', './.gitleaks.toml']),
  '--gitleaks-ignore-path': new Set(['.', './', '.gitleaksignore', './.gitleaksignore']), '-i': new Set(['.', './', '.gitleaksignore', './.gitleaksignore']),
};

/** null when argv is not an accepted full-history scan; otherwise whether it also covers merge commits. */
export function scanCoverage(argv, { sizeGuard = false } = {}) {
  if (!Array.isArray(argv) || argv[0] !== 'gitleaks' || !['git', 'detect'].includes(argv[1])) return null;
  const detect = argv[1] === 'detect';
  const positional = [];
  let sizeFlags = 0;
  let logFlags = 0;
  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];
    if (typeof arg !== 'string') return null;
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++index]);
    if (!flag.startsWith('-')) positional.push(arg);
    else if (OUTPUT_FLAGS.has(flag) && inline === undefined) continue;
    else if (flag === '--redact') { if (inline !== undefined && !/^\d+$/.test(inline)) return null; }
    else if (OUTPUT_OPTIONS.has(flag)) { if (typeof value() !== 'string') return null; }
    else if (PINNED[flag]) { if (!PINNED[flag].has(value())) return null; }
    else if (detect && (flag === '--source' || flag === '-s')) { if (!ROOT.has(value())) return null; }
    else if (flag === '--log-opts') { if (++logFlags > 1 || value() !== MERGE_LOG_OPTS) return null; }
    else if (flag === '--max-target-megabytes') {
      const limit = value();
      if (++sizeFlags > 1 || typeof limit !== 'string' || !DECIMAL.test(limit) || (Number(limit) > 0 && !sizeGuard)) return null;
    }
    else return null;
  }
  const rooted = detect ? positional.length === 0 : positional.length <= 1 && positional.every((item) => ROOT.has(item));
  return rooted ? { merges: logFlags === 1 } : null;
}

/** Returns why the arguments cannot be used, or null. */
export function argumentProblem(args) {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return '参数必须都是字符串';
  if (args[0] !== 'git') return '第一个参数必须是 git（扫描 git 历史）';
  let logOpts = 0;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (flag === '--log-level' || flag === '-l') return '日志级别由本脚本控制，不能传 --log-level';
    if (flag === '--log-opts') {
      const value = inline ?? args[++index];
      if (value !== MERGE_LOG_OPTS || ++logOpts > 1) return `--log-opts 必须且只能写一次：--log-opts=${MERGE_LOG_OPTS}`;
    }
  }
  return logOpts === 1 ? null : `缺少 --log-opts=${MERGE_LOG_OPTS}`;
}

/** The local gate's form: argumentProblem plus the closed grammar `devkit check` uses (scanCoverage). */
export function gateArgumentProblem(args) {
  const basic = argumentProblem(args);
  if (basic) return basic;
  const coverage = scanCoverage(['gitleaks', ...args], { sizeGuard: true });
  return coverage?.merges ? null : '参数不在门禁的封闭语法内：只能用 .gitleaks.toml 扫描仓库根目录的全部历史，不能改变范围、配置或退出码（见 shadow-devkit docs/standards/ci-local-gate.md §2）';
}

/** git's trace output also reaches gitleaks' stderr; turn it off so only real git errors count. */
export function scanEnvironment(source = process.env) {
  return {
    ...Object.fromEntries(Object.entries(source).filter(([name]) => !/^GIT_TRACE/.test(name))),
    GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0',
  };
}

// Variables that point git at a repository. git sets them inside hooks, where they win over the directory git runs in.
const REPOSITORY_ENV = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE']);
export const withoutRepositoryEnv = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !REPOSITORY_ENV.has(name)));

/**
 * Adds log.showRoot=true: with the setting off, git prints no patch for a root commit and its files go unscanned.
 * GIT_CONFIG_PARAMETERS is what `git -c` sets; it wins over config files and GIT_CONFIG_COUNT, and its last entry counts.
 */
const showingRoots = (env) => ({ ...env, GIT_CONFIG_PARAMETERS: `${env.GIT_CONFIG_PARAMETERS ?? ''} 'log.showRoot'='true'`.trim() });

// What is shown: gitleaks' own summary lines, warnings and errors, each one line and capped. Anything else (debug and
// trace records, their continuation lines, unknown text) is dropped: a debug record can hold file content, and a value
// with a newline in it can produce a continuation line that looks like a record of its own.
const SUMMARY = /^(\d+ commits scanned\.|scanned ~\d+ bytes .*|no leaks found|leaks found: \d+)$/;
const SHOWN_MAX = 300;
// The abort is gitleaks' own message at a fixed place: a debug record whose message is exactly "command aborted".
const ABORTED = /^\d{1,2}:\d{2}[AP]M DBG command aborted(?: error="([^"]*)")?(?: |$)/;

/** Splits gitleaks' stderr into records: shows summary lines, warnings and errors, collects the incompleteness signs. */
export function createLogFilter(show) {
  const state = { gitErrors: [], aborted: [] };
  let pending = '';
  const line = (raw) => {
    const text = raw.replace(ANSI, '');
    const record = text.match(RECORD);
    if (!record) return; // a continuation line, or text that is not a gitleaks record
    const level = record[1];
    const message = text.slice(record[0].length);
    const aborted = text.match(ABORTED);
    if (aborted) state.aborted.push(aborted[1] ?? 'unknown');
    if (level === 'ERR' && message.startsWith('[git] ')) state.gitErrors.push(message.slice(0, SHOWN_MAX));
    const shown = level === 'ERR' || level === 'FTL' || level === 'WRN' || (level === 'INF' && SUMMARY.test(message));
    if (shown) show(`${text.slice(0, record[0].length + SHOWN_MAX)}\n`);
  };
  return {
    state,
    write(chunk) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      lines.forEach(line);
    },
    end() {
      if (pending) line(pending);
      pending = '';
    },
  };
}

function gitOut(cwd, env, args) {
  const result = spawnSync('git', args, { cwd, env: scanEnvironment(env), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 && !result.error ? result.stdout : null;
}

function existingCommits(cwd, env, shas) {
  const wanted = new Set(shas);
  // A pruned tip of a partial clone must count as gone, not be downloaded again.
  const result = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    cwd, env: { ...scanEnvironment(env), GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8', input: `${[...wanted].join('\n')}\n`, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) return [];
  const found = result.stdout.split('\n').map((line) => line.split(' ')).filter(([sha, type]) => type === 'commit' && wanted.has(sha));
  return [...new Set(found.map(([sha]) => sha))];
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const fileDigest = (file) => (existsSync(file) ? sha256(readFileSync(file)) : 'absent');

/** What decides, next to the commit itself, whether git prints a file as text: settings and attributes. */
function patchInputs(cwd, env) {
  const own = gitOut(cwd, env, ['rev-parse', '--path-format=absolute', '--git-path', 'info/attributes'])?.trim();
  const settings = patchSettings(cwd, env, { command: true });
  const tracked = gitOut(cwd, env, ['ls-files', '--stage', '-z', '--', '.gitattributes', ':(glob)**/.gitattributes']);
  if (!own || settings === null || tracked === null) throw new Error('cannot read the patch settings');
  // The user's and the system's attribute files; git prints nothing for one that is switched off.
  const shared = ['GIT_ATTR_GLOBAL', 'GIT_ATTR_SYSTEM'].map((name) => gitOut(cwd, env, ['var', name])?.trim()).filter(Boolean);
  const inTree = tracked.split('\0').filter(Boolean).map((entry) => path.join(cwd, entry.slice(entry.indexOf('\t') + 1)));
  const files = [own, ...shared, path.join(cwd, '.gitattributes'), ...inTree];
  return [settings, tracked, files.map((file) => [file, fileDigest(file)]), attributeTree(cwd, env)];
}

/** Everything that decides what a scan of one commit reports; a record made under another key is not reused. */
export function historyKey({ cwd, env, args, version, gitVersion }) {
  return sha256(JSON.stringify({
    schema: HISTORY_SCHEMA, version, gitVersion, args,
    config: fileDigest(path.join(cwd, '.gitleaks.toml')),
    ignore: fileDigest(path.join(cwd, '.gitleaksignore')),
    env: Object.entries(env).filter(([name]) => /^GITLEAKS_/.test(name)).sort(),
    patch: patchInputs(cwd, env),
  }));
}

function readHistory(file) {
  try {
    const record = JSON.parse(readFileSync(file, 'utf8'));
    const tipsOk = Array.isArray(record?.tips) && record.tips.length > 0 && record.tips.every((tip) => SHA.test(tip));
    return record?.schema === HISTORY_SCHEMA && typeof record.key === 'string' && tipsOk && typeof record.completedAt === 'string' && typeof record.fullScanAt === 'string' ? record : null;
  } catch {
    return null;
  }
}

/**
 * Decides how this scan runs. Returns { args, record, note }: `args` are the gitleaks arguments to run, `record` is what
 * to write after a passing scan (null: write nothing), `note` explains an incremental scan. Any doubt falls back to the
 * configured arguments, which scan the full history.
 */
export function planScan(args, { cwd, env, version, now = Date.now() }) {
  const legacy = configuredScan(args);
  try {
    return planIncremental(args, { cwd, env, version, now }) ?? legacy;
  } catch {
    return legacy;
  }
}

// Above this length the explicit tip list could hit the per-argument limit (Linux: 128 KiB); scan the configured way.
export const MAX_LOG_OPTS_BYTES = 96 * 1024;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// Git state that changes what `git log` shows for a commit that is already recorded: replacement objects and grafts.
// The record assumes a commit's ancestry and patch never change, so any of these turns the incremental mode off.
const HISTORY_REWRITE_ENV = ['GIT_GRAFT_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE'];

/**
 * Resolves the scan range to commit ids: the same ref set as MERGE_LOG_OPTS' `--exclude=… --all`. Returns null when the
 * ids would not describe the same history (shallow clone, grafts, replacement objects) or `cwd` is neither the root of
 * the work tree nor the repository's own git directory (which is what triage scans).
 */
function resolveTips({ cwd, env }) {
  if (HISTORY_REWRITE_ENV.some((name) => env[name] !== undefined)) return null;
  const commonDir = gitOut(cwd, env, ['rev-parse', '--path-format=absolute', '--git-common-dir'])?.trim();
  if (!commonDir) return null;
  const here = realpathSync(cwd);
  if (realpathSync(commonDir) !== here) {
    const top = gitOut(cwd, env, ['rev-parse', '--show-toplevel'])?.trim();
    if (!top || realpathSync(top) !== here) return null;
  }
  if (gitOut(cwd, env, ['rev-parse', '--is-shallow-repository'])?.trim() !== 'false') return null;
  const grafts = gitOut(cwd, env, ['rev-parse', '--path-format=absolute', '--git-path', 'info/grafts'])?.trim();
  if (!grafts || existsSync(grafts) || existsSync(path.join(commonDir, 'info', 'grafts'))) return null;
  const replaced = gitOut(cwd, env, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/']);
  if (replaced === null || replaced.trim() !== '') return null;
  const tipsOut = gitOut(cwd, env, ['rev-list', '--no-walk', `--exclude=${CHECKPOINT_REFS}`, '--all']);
  if (tipsOut === null) return null;
  const tips = [...new Set(tipsOut.split('\n').filter(Boolean))].sort();
  return tips.length > 0 && tips.every((tip) => SHA.test(tip)) ? { commonDir, tips } : null;
}

/** The log options for explicit tips; `--` keeps a file named like a commit from making a revision ambiguous. */
function tipLogOpts(tips, known = []) {
  const base = SCAN_LOG_OPTS.split(' ').filter((opt) => opt !== `--exclude=${CHECKPOINT_REFS}` && opt !== '--all');
  return [...base, ...tips, ...(known.length > 0 ? ['--not', ...known] : []), '--'].join(' ');
}

function withLogOpts(args, logOpts) {
  const swapped = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--log-opts') { swapped.push(arg, logOpts); index++; }
    else if (arg.startsWith('--log-opts=')) swapped.push(`--log-opts=${logOpts}`);
    else swapped.push(arg);
  }
  return swapped;
}

/** The scan as configured: every ref, resolved by git itself, and nothing recorded. */
const configuredScan = (args) => ({ args: withLogOpts(args, SCAN_LOG_OPTS), record: null, note: null });

/** Returns null whenever the incremental mode cannot be trusted; the caller then runs the configured arguments. */
function planIncremental(args, { cwd, env, version, now }) {
  if (env.SECRETS_SCAN_FULL === '1') return null;
  // A config outside the root .gitleaks.toml (GITLEAKS_CONFIG*, or `[extend] path`) is not part of the key: scan in full.
  if (Object.keys(env).some((name) => /^GITLEAKS_/.test(name))) return null;
  // `[extend] path` pulls in a file the key does not hash. TOML can spell that key many ways (case, quotes, dotted keys,
  // inline tables, \u escapes), so fail closed: any singular "path" (plural `paths` is the allowlist key) or any \u/\U
  // escape in the file turns the incremental mode off. A false hit only costs a full scan.
  const config = path.join(cwd, '.gitleaks.toml');
  if (existsSync(config)) {
    const raw = readFileSync(config, 'utf8');
    if (/path/i.test(raw.replace(/paths/gi, '')) || /\\[uU]/.test(raw)) return null;
  }
  const range = resolveTips({ cwd, env });
  const gitVersion = gitOut(cwd, env, ['--version'])?.trim();
  if (!range || !gitVersion) return null;
  // Resolved once, so what is recorded is exactly what was scanned.
  const { commonDir, tips } = range;
  const key = historyKey({ cwd, env, args, version, gitVersion });
  const file = path.join(commonDir, HISTORY_FILE);
  const previous = readHistory(file);
  // Age counts from the last full scan, not the last incremental one, so a full rescan still happens on schedule.
  const ageHours = previous ? (now - Date.parse(previous.fullScanAt)) / 3_600_000 : Infinity;
  // A recorded tip that no longer exists (pruned after a branch was deleted) would make `git log` fail; drop it, which only
  // means commits reachable from it alone are scanned again.
  const known = previous ? existingCommits(cwd, env, previous.tips) : [];
  let usable = Boolean(previous && previous.key === key && ageHours >= 0 && ageHours < INCREMENTAL_MAX_AGE_HOURS && known.length > 0);
  const build = (withKnown) => tipLogOpts(tips, withKnown ? known : []);
  let logOpts = build(usable);
  if (usable && logOpts.length > MAX_LOG_OPTS_BYTES) { usable = false; logOpts = build(false); }
  if (logOpts.length > MAX_LOG_OPTS_BYTES) return null;
  let note = null;
  if (usable) {
    const fresh = gitOut(cwd, env, ['rev-list', '--count', ...tips, '--not', ...known, '--'])?.trim() ?? '?';
    note = `增量扫描：只扫 ${fresh} 个新提交，更早的历史已以相同规则扫过（上次全量 ${previous.fullScanAt}；规则、配置、gitleaks 或 git 版本变化，或距上次全量超过 ${INCREMENTAL_MAX_AGE_HOURS} 小时，会自动全量）`;
  }
  return {
    args: withLogOpts(args, logOpts),
    tips,
    record: { file, keyInput: { cwd, env, args, version, gitVersion }, value: { schema: HISTORY_SCHEMA, key, tips, mode: usable ? 'incremental' : 'full', fullScanAt: usable ? previous.fullScanAt : null } },
    note,
  };
}

function writeHistory(record, completedAt) {
  // The rules gitleaks just used must still be the ones the key describes; if a file changed during the scan, record nothing.
  try {
    if (historyKey(record.keyInput) !== record.value.key) return false;
  } catch {
    return false;
  }
  const temp = `${record.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    mkdirSync(path.dirname(record.file), { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ ...record.value, fullScanAt: record.value.fullScanAt ?? completedAt, completedAt }, null, 2)}\n`);
    renameSync(temp, record.file);
    return statSync(record.file).isFile();
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* the record stays as it was; the caller warns */ }
    return false;
  }
}

/** The remotes git may download absent objects from; empty for a complete clone. */
function promisorRemotes(cwd, env) {
  // git also takes a remote that only has a filter for a promisor.
  const listed = gitOut(cwd, env, ['config', '--get-regexp', '^remote\\..*\\.(promisor|partialclonefilter)$']) ?? '';
  const names = listed.split('\n').filter((line) => !/\.promisor (false|no|off|0|)$/i.test(line)).map((line) => line.match(/^remote\.(.+)\.(?:promisor|partialclonefilter)(?: |$)/)?.[1]);
  // The older spelling; git treats the remote it names as a promisor as well.
  names.push(gitOut(cwd, env, ['config', '--get', 'extensions.partialClone'])?.trim());
  return [...new Set(names.filter(Boolean))];
}

/** Ids of the objects reachable from `tips` that are not in the local object store, or null when git cannot tell. */
function absentObjects(cwd, env, tips) {
  const result = spawnSync('git', ['rev-list', '--objects', '--missing=print', '--stdin'], {
    cwd, env: scanEnvironment(env), encoding: 'utf8', input: `${tips.join('\n')}\n`, maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) return null;
  return result.stdout.split('\n').filter((line) => line.startsWith('?')).map((line) => line.slice(1).split(' ')[0]);
}

// An absent tree hides the objects below it, so a download can reveal more absent ones.
const FETCH_ROUNDS = 10;

/**
 * Prepares the scan of a partial clone (see the header). Returns null when the clone is complete or its range cannot be
 * resolved to ids (the scan then runs as configured, where a download error still fails it), { problem } when objects
 * are absent and cannot be downloaded, otherwise { args, env, dispose }.
 */
function partialCloneView(plan, { cwd, env, say }) {
  if (cwd === null) return null;
  const remotes = promisorRemotes(cwd, env);
  if (remotes.length === 0) return null;
  const tips = plan.tips ?? resolveTips({ cwd, env })?.tips;
  const args = plan.tips ? plan.args : tips && withLogOpts(plan.args, tipLogOpts(tips));
  if (!tips || (!plan.tips && tipLogOpts(tips).length > MAX_LOG_OPTS_BYTES)) return null;
  // Keep a download from writing a filter into the repository's config or a commit-graph, and from starting maintenance.
  const quietly = ['fetch.writeCommitGraph=false', 'maintenance.auto=false', 'gc.auto=0', ...remotes.map((remote) => `remote.${remote}.partialclonefilter=blob:none`)].flatMap((setting) => ['-c', setting]);
  let absent = absentObjects(cwd, env, tips);
  for (let round = 0; absent?.length > 0 && round < FETCH_ROUNDS; round++) {
    say(`部分克隆缺 ${absent.length} 个历史对象，先从 ${remotes.join('、')} 补取`);
    const before = absent.length;
    const first = absent[0];
    for (const remote of remotes) {
      // The command git itself runs to download objects on demand, with all ids in one batch.
      spawnSync('git', [...quietly, '-c', 'fetch.negotiationAlgorithm=noop', 'fetch', remote, '--quiet', '--no-tags', '--no-write-fetch-head',
        '--recurse-submodules=no', '--no-auto-maintenance', '--filter=blob:none', '--stdin'], {
        cwd, env: scanEnvironment(env), input: `${absent.join('\n')}\n`, stdio: ['pipe', 'ignore', 'ignore'],
      });
      absent = absentObjects(cwd, env, tips);
      if (!absent || absent.length === 0) break;
    }
    if (absent?.length === before && absent[0] === first) {
      if (remotes.length === 1) break; // no progress
      // A remote refuses the whole batch when it lacks one id, so with several remotes let git ask for each id on its own.
      spawnSync('git', [...quietly, 'cat-file', '--batch-check'], { cwd, env: scanEnvironment(env), input: `${absent.join('\n')}\n`, stdio: ['pipe', 'ignore', 'ignore'] });
      absent = absentObjects(cwd, env, tips);
      if (absent?.length === before && absent[0] === first) break;
    }
  }
  if (!absent) return { problem: '无法核对部分克隆的历史对象是否齐全（git rev-list 失败）' };
  if (absent.length > 0) {
    return { problem: `部分克隆缺 ${absent.length} 个历史对象，远端补取不到（如 ${absent.slice(0, 3).join('、')}）：检查网络与远端权限；远端改写过历史时，清理本机仍指向旧历史的引用，或改用完整克隆` };
  }
  const gitPath = (name) => gitOut(cwd, env, ['rev-parse', '--path-format=absolute', '--git-path', name])?.replace(/\n$/, '');
  // Variables that point git at a repository (set inside hooks) must not override the view.
  const clean = withoutRepositoryEnv(env);
  let root = null;
  const dispose = () => { if (root) rmSync(root, { recursive: true, force: true }); };
  try {
    root = mkdtempSync(path.join(os.tmpdir(), 'secrets-scan-'));
    const gitDir = path.join(root, '.git');
    const objects = gitPath('objects');
    const attributes = gitPath('info/attributes');
    const index = gitPath('index');
    const format = gitOut(cwd, env, ['rev-parse', '--show-object-format'])?.trim();
    const settings = patchSettings(cwd, env);
    if (!objects || !attributes || !index || !format || settings === null) throw new Error('git rev-parse');
    if (gitOut(root, clean, ['init', '--quiet', '--template=', `--object-format=${format}`, '.']) === null) throw new Error('git init');
    for (const name of [path.join('objects', 'info'), 'info']) mkdirSync(path.join(gitDir, name), { recursive: true });
    writeFileSync(path.join(gitDir, 'objects', 'info', 'alternates'), `${objects}\n`);
    writeFileSync(path.join(gitDir, 'config'), settings, { flag: 'a' });
    // Attributes decide whether a file is shown as text or skipped as binary, so the view must use the same ones. git
    // reads them from info/attributes, the work tree and (for a file missing there) the index.
    if (existsSync(attributes)) copyFileSync(attributes, path.join(gitDir, 'info', 'attributes'));
    const tree = attributeTree(cwd, env);
    return { args, env: { ...clean, GIT_DIR: gitDir, GIT_WORK_TREE: realpathSync(cwd), GIT_INDEX_FILE: index, ...(tree ? { GIT_ATTR_SOURCE: tree } : {}) }, dispose };
  } catch {
    dispose();
    return { problem: '无法为部分克隆建立临时扫描目录' };
  }
}

// Settings that can change the patch git prints. Everything else, such as remotes and credentials, stays out of the view.
const PATCH_SECTIONS = new Set(['core', 'diff', 'format', 'i18n', 'log', 'merge']);
// These describe the repository itself; `git init` wrote the view's own values.
const OWN_SETTINGS = new Set(['core.bare', 'core.repositoryformatversion', 'core.worktree']);

/**
 * The tree git also reads attributes from (GIT_ATTR_SOURCE, attr.tree) as an id, or null. It can be given as a branch
 * name or `<branch>:<directory>`, which the view does not have; git ignores an attr.tree it cannot resolve without a word.
 */
function attributeTree(cwd, env) {
  const source = env.GIT_ATTR_SOURCE ?? gitOut(cwd, env, ['config', '--get', 'attr.tree'])?.trim();
  return source ? gitOut(cwd, env, ['rev-parse', '--verify', '--quiet', source])?.trim() ?? null : null;
}

/** The repository's patch settings as config file text, or null when git cannot list them. */
function patchSettings(cwd, env, { command = false } = {}) {
  const listed = gitOut(cwd, env, ['config', '--list', '--null', '--show-scope']);
  if (listed === null) return null;
  const quote = (text) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
  const fields = listed.split('\0');
  let text = '';
  for (let index = 0; index + 1 < fields.length; index += 2) {
    // `command` settings (GIT_CONFIG_COUNT, git -c) reach the view through the environment.
    if (fields[index] === 'command' && !command) continue;
    const end = fields[index + 1].indexOf('\n');
    const key = end < 0 ? fields[index + 1] : fields[index + 1].slice(0, end);
    const section = key.slice(0, key.indexOf('.'));
    if (!PATCH_SECTIONS.has(section) || OWN_SETTINGS.has(key)) continue;
    const name = key.slice(key.lastIndexOf('.') + 1);
    const sub = key.slice(section.length + 1, -name.length - 1);
    const heading = sub ? `${section} "${sub.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : section;
    text += `[${heading}]\n\t${name}${end < 0 ? '' : ` = ${quote(fields[index + 1].slice(end + 1))}`}\n`;
  }
  return text;
}
/**
 * Runs gitleaks with `args` (validated by gateArgumentProblem, or argumentProblem when strict is false). Resolves to
 * { status, incomplete, gitErrors, aborted, version }; status is gitleaks' own exit code unless the scan could not
 * start or was incomplete with exit 0, which become INCOMPLETE_EXIT. `history` names the repository gitleaks is pointed
 * at, so that a partial clone can be prepared; a caller whose `args` name another target than `cwd` has to pass it.
 */
export function runSecretsScan(args, { cwd = process.cwd(), env = process.env, gitleaks = 'gitleaks', stdout = process.stdout, stderr = process.stderr, strict = true, incremental = strict, history = strict ? cwd : null, now = Date.now } = {}) {
  const fail = (message) => {
    stderr.write(`secrets-scan: ${message}\n`);
    return Promise.resolve({ status: INCOMPLETE_EXIT, incomplete: true, gitErrors: [], aborted: [], version: null });
  };
  // strict: the local gate's closed grammar. Triage passes strict: false for its own config, report and exit code.
  const problem = strict ? gateArgumentProblem(args) : argumentProblem(args);
  if (problem) return fail(problem);
  const probe = spawnSync(gitleaks, ['version'], { cwd, env, encoding: 'utf8' });
  const version = (probe.stdout ?? '').trim().replace(/^v/, '');
  if (probe.error || probe.status !== 0) return fail(`无法运行 ${gitleaks} version（${probe.error?.code ?? probe.status}）`);
  if (!SUPPORTED_GITLEAKS.includes(version)) {
    return fail(`gitleaks ${version || '未知版本'} 未经核实（支持 ${SUPPORTED_GITLEAKS.join('、')}）：它的日志格式和出错行为决定能否发现不完整的扫描。核实后更新 shadow-devkit 的 templates/ci/secrets-scan.mjs 再同步。`);
  }
  // git log ends at a shallow clone's boundary without an error, so nothing after this point would notice the missing part.
  if (strict && gitOut(cwd, env, ['rev-parse', '--is-shallow-repository'])?.trim() === 'true') {
    return fail('这是浅克隆，更早的历史不在本机，扫描不可能完整：先运行 git fetch --unshallow');
  }
  // Only the gate form is incremental: triage (strict: false) and every doubt keep the configured full-history scan.
  const plan = strict && incremental ? planScan(args, { cwd, env, version, now: now() }) : configuredScan(args);
  if (plan.note) stderr.write(`secrets-scan: ${plan.note}\n`);
  const view = partialCloneView(plan, { cwd: history, env, say: (message) => stderr.write(`secrets-scan: ${message}\n`) });
  if (view?.problem) return fail(view.problem);
  const scan = new Promise((resolve) => {
    const child = spawn(gitleaks, [...(view?.args ?? plan.args), '--no-color', '--log-level', 'debug'], { cwd, env: showingRoots(scanEnvironment(view?.env ?? env)), stdio: ['ignore', 'pipe', 'pipe'] });
    const filter = createLogFilter((text) => stderr.write(text));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => stdout.write(chunk));
    child.stderr.on('data', (chunk) => filter.write(chunk));
    child.on('error', (error) => {
      stderr.write(`secrets-scan: 无法启动 ${gitleaks}（${error.code}）\n`);
      resolve({ status: INCOMPLETE_EXIT, incomplete: true, gitErrors: [], aborted: [], version });
    });
    child.on('close', (code, signal) => {
      filter.end();
      const { gitErrors, aborted } = filter.state;
      const incomplete = gitErrors.length > 0 || aborted.length > 0 || signal !== null;
      if (incomplete) {
        const reasons = [
          ...gitErrors.slice(0, 5).map((text) => `git 报错：${text}`),
          ...aborted.map((reason) => `git 异常退出：${reason}`),
          ...(signal ? [`gitleaks 被信号 ${signal} 终止`] : []),
        ];
        stderr.write(`secrets-scan: 扫描不完整，部分历史没有被扫描，不能判定为通过：\n${reasons.map((reason) => `  - ${reason}`).join('\n')}\n`);
      }
      const status = code === null ? INCOMPLETE_EXIT : code;
      const final = incomplete && status === 0 ? INCOMPLETE_EXIT : status;
      // Only a complete, passing scan extends the scanned history; a leak or an incomplete scan leaves the record as it was.
      if (final === 0 && plan.record && !writeHistory(plan.record, new Date(now()).toISOString())) {
        stderr.write('secrets-scan: 无法写入扫描记录，下次仍从上一份记录（或全量）开始\n');
      }
      resolve({ status: final, incomplete, gitErrors, aborted, version, mode: plan.record?.value.mode ?? 'configured' });
    });
  });
  return scan.finally(() => view?.dispose());
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) {
  const { status } = await runSecretsScan(process.argv.slice(2));
  process.exitCode = status;
}
