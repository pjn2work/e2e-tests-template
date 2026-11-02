#!/usr/bin/env ts-node
/**
 * Test inventory, tag validation and @tid auto-assignment.
 *
 * Scans every *.spec.ts under src/tests/ (except src/tests/unit/, the framework's own unit tests) and:
 *   1. assigns a new `@tid:NNNN` to every test that has none (files are edited in place);
 *   2. prints the spec files grouped by feature group;
 *   3. prints the test distribution by feature group × level, and by feature group × optional tag;
 *   4. validates the required tags of every test (@fg, @level, @tid, @fmap);
 *   5. checks that every (@fg, level) combination has a CI job in .gitlab-ci.yml to run it.
 *
 * Usage:
 *   npm run tests:validation
 *
 * Exit code: 0 when everything is valid, 1 when tag validation or CI coverage found issues
 * (so it can run as a CI / pre-commit check — run it locally first so missing @tid tags get assigned).
 *
 * Tag rules (see src/docs/developer.md → "Test tags"):
 *   - exactly one `@fg:{feature}`;
 *   - exactly one `@level:(critical|high|medium|low)` — visual tests (`@type:visual`) are exempt;
 *   - exactly one `@tid:NNNN` (4 digits, unique across the suite);
 *   - at least one `@fmap:fNNtNNN` (a test may cover several feature-map entries).
 * Tags on a `test.describe(..., { tag: [...] })` block are inherited by the tests inside it.
 */

import * as fs from 'fs';
import * as path from 'path';

const VALID_LEVELS = ['critical', 'high', 'medium', 'low'];
/** Directories under src/tests/ that hold framework tests, not product tests — not validated. */
const IGNORED_DIRS = ['unit'];

// ── Regex building blocks ─────────────────────────────────────────────────────

/** A single-, double- or backtick-quoted string literal (handles escapes). */
const STR = `(?:'(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*"|\`(?:[^\`\\\\]|\\\\.)*\`)`;
const TEST_CALL = `\\btest(?:\\.(?:skip|only|fixme|fail))?\\s*\\(\\s*`;

/** test.describe('name', { ... tag: [ <1> ] */
const describeTagRegex = () => new RegExp(`\\btest\\.describe(?:\\.[a-zA-Z]+)?\\s*\\(\\s*${STR}\\s*,\\s*\\{[\\s\\S]*?tag\\s*:\\s*\\[([\\s\\S]*?)]`, 'g');
/** test('<1 name>', { ... tag: [ <2> ] */
const testWithTagRegex = () => new RegExp(`${TEST_CALL}(${STR})\\s*,\\s*\\{[\\s\\S]*?tag\\s*:\\s*\\[([\\s\\S]*?)]`, 'g');
/** test('<1 name>', async ...)  or  test('<1 name>', {}, async ...) */
const testNoTagRegex = () => new RegExp(`${TEST_CALL}(${STR})\\s*(?:,\\s*\\{\\s*\\})?\\s*,\\s*async\\s`, 'g');

const unquote = (literal: string): string => literal.slice(1, -1);

// ── Spec file discovery and parsing ───────────────────────────────────────────

/**
 * Recursively find all .spec.ts files in a directory (skipping IGNORED_DIRS at the top level).
 */
function findSpecFiles(dir: string, root: string = dir): string[] {
  const files: string[] = [];

  for (const item of fs.readdirSync(dir)) {
    const fullPath = path.join(dir, item);
    const stat = fs.statSync(fullPath);

    if (stat.isDirectory()) {
      if (dir === root && IGNORED_DIRS.includes(item)) continue;
      files.push(...findSpecFiles(fullPath, root));
    } else if (item.endsWith('.spec.ts')) {
      files.push(fullPath);
    }
  }

  return files;
}

interface TagInfo {
  fgs: string[];
  levels: string[];
  tids: string[];
  fmaps: string[];
  smoke: boolean;
  release: boolean;
  slow: boolean;
  visual: boolean;
}

function parseTagSection(tagSection: string): TagInfo {
  const all = (re: RegExp) => [...tagSection.matchAll(re)].map(m => m[1]);
  return {
    fgs:     all(/@fg:(\w+)/g),
    levels:  all(/@level:(\w+)/g),
    tids:    all(/@tid:(\w+)/g),
    fmaps:   all(/@fmap:([\w-]+)/g),
    smoke:   /@smoke\b/.test(tagSection),
    release: /@release\b/.test(tagSection),
    slow:    /@slow\b/.test(tagSection),
    visual:  /@type:visual\b/.test(tagSection),
  };
}

function mergeTags(own: TagInfo, inherited?: TagInfo): TagInfo {
  if (!inherited) return own;
  return {
    fgs:     [...own.fgs, ...inherited.fgs],
    levels:  [...own.levels, ...inherited.levels],
    tids:    [...own.tids, ...inherited.tids],
    fmaps:   [...own.fmaps, ...inherited.fmaps],
    smoke:   own.smoke || inherited.smoke,
    release: own.release || inherited.release,
    slow:    own.slow || inherited.slow,
    visual:  own.visual || inherited.visual,
  };
}

interface ParsedTest {
  name: string;
  /** Tags of the test merged with the tags of its enclosing describe block */
  tags: TagInfo;
  /** @tid tags written on the test itself (not inherited) */
  ownTids: string[];
  /** Index of the enclosing tagged describe block, if any */
  describeIndex: number | undefined;
}

interface ParsedFile {
  describes: TagInfo[];
  tests: ParsedTest[];
}

/**
 * Extract test blocks with their tags from a spec file.
 * Tests inherit tags from the nearest preceding tagged describe block.
 */
function parseSpecFile(filePath: string): ParsedFile {
  const content = fs.readFileSync(filePath, 'utf-8');

  const describeBlocks: Array<{ pos: number; tags: TagInfo }> = [];
  const dRe = describeTagRegex();
  let dm: RegExpExecArray | null;
  while ((dm = dRe.exec(content)) !== null) {
    describeBlocks.push({ pos: dm.index, tags: parseTagSection(dm[1]) });
  }
  const coveringDescribe = (offset: number): number | undefined => {
    let idx: number | undefined;
    describeBlocks.forEach((d, i) => { if (d.pos < offset) idx = i; });
    return idx;
  };

  const tests: ParsedTest[] = [];
  const testPositions = new Set<number>();

  const wRe = testWithTagRegex();
  let match: RegExpExecArray | null;
  while ((match = wRe.exec(content)) !== null) {
    testPositions.add(match.index);
    const own = parseTagSection(match[2]);
    const describeIndex = coveringDescribe(match.index);
    tests.push({
      name: unquote(match[1]),
      tags: mergeTags(own, describeIndex !== undefined ? describeBlocks[describeIndex].tags : undefined),
      ownTids: own.tids,
      describeIndex,
    });
  }

  const nRe = testNoTagRegex();
  while ((match = nRe.exec(content)) !== null) {
    if (testPositions.has(match.index)) continue;
    const describeIndex = coveringDescribe(match.index);
    tests.push({
      name: unquote(match[1]),
      tags: describeIndex !== undefined ? describeBlocks[describeIndex].tags : parseTagSection(''),
      ownTids: [],
      describeIndex,
    });
  }

  return { describes: describeBlocks.map(d => d.tags), tests };
}

const fgOf = (t: ParsedTest): string => t.tags.fgs[0] ?? 'unknown';
const levelOf = (t: ParsedTest): string => t.tags.levels[0] ?? 'none';

// ── Table helpers ─────────────────────────────────────────────────────────────

/**
 * Prints a feature-group matrix. `columns` are counted per row; `totalOf` gives the row total.
 */
function printMatrix<K extends string, R extends Record<K, number>>(
  title: string,
  distribution: Record<string, R>,
  columns: Array<{ key: K; label: string }>,
  totalOf: (row: R) => number,
): void {
  const features = Object.keys(distribution).sort();
  const sum = (key: K) => features.reduce((n, f) => n + distribution[f][key], 0);
  const grandTotal = features.reduce((n, f) => n + totalOf(distribution[f]), 0);

  const featureW = Math.max('Feature Group'.length, ...features.map(f => f.length));
  const widths = columns.map(c => Math.max(c.label.length, sum(c.key).toString().length));
  const totalW = Math.max('Total'.length, grandTotal.toString().length);
  const separatorWidth = featureW + widths.reduce((n, w) => n + 3 + w, 0) + 3 + totalW;
  const cell = (n: number, w: number, showZero = false) => (n > 0 || showZero ? n.toString() : '').padStart(w);

  console.log(`\n📊 ${title}\n`);
  console.log('─'.repeat(separatorWidth));
  console.log(
    'Feature Group'.padEnd(featureW) +
    columns.map((c, i) => ` │ ${c.label.padStart(widths[i])}`).join('') +
    ` │ ${'Total'.padStart(totalW)}`,
  );
  console.log('─'.repeat(separatorWidth));
  for (const feature of features) {
    const row = distribution[feature];
    console.log(
      feature.padEnd(featureW) +
      columns.map((c, i) => ` │ ${cell(row[c.key], widths[i])}`).join('') +
      ` │ ${cell(totalOf(row), totalW)}`,
    );
  }
  console.log('─'.repeat(separatorWidth));
  console.log(
    'TOTAL'.padEnd(featureW) +
    columns.map((c, i) => ` │ ${cell(sum(c.key), widths[i], true)}`).join('') +
    ` │ ${cell(grandTotal, totalW, true)}`,
  );
  console.log('─'.repeat(separatorWidth));
  console.log();
}

// ── Distribution tables ───────────────────────────────────────────────────────

type LevelKey = 'critical' | 'high' | 'medium' | 'low' | 'none' | 'visual' | 'release';
type OptionalTagKey = 'smoke' | 'release' | 'slow' | 'visual';

/**
 * Feature group × level. Visual tests without a level are counted in "Visual"; "None" means a test
 * with neither a valid level nor @type:visual (a validation error). "Release" is an overlay column
 * (release tests also have a level) and is not added to the total.
 */
function printLevelTable(specFiles: string[]): void {
  const distribution: Record<string, Record<LevelKey, number>> = {};

  for (const filePath of specFiles) {
    for (const t of parseSpecFile(filePath).tests) {
      const fg = fgOf(t);
      distribution[fg] ??= { critical: 0, high: 0, medium: 0, low: 0, none: 0, visual: 0, release: 0 };
      const level = levelOf(t);
      if (t.tags.release) distribution[fg].release++;
      if (VALID_LEVELS.includes(level)) distribution[fg][level as LevelKey]++;
      else if (t.tags.visual) distribution[fg].visual++;
      else distribution[fg].none++;
    }
  }

  printMatrix('Test Distribution by Feature Group and Level', distribution, [
    { key: 'critical', label: 'Critical' },
    { key: 'high', label: 'High' },
    { key: 'medium', label: 'Medium' },
    { key: 'low', label: 'Low' },
    { key: 'visual', label: 'Visual' },
    { key: 'none', label: 'None' },
    { key: 'release', label: 'Release' },
  ], row => row.critical + row.high + row.medium + row.low + row.visual + row.none);
}

/**
 * Feature group × optional tag (@smoke, @release, @slow, @type:visual). A test can carry several.
 */
function printOptionalTagTable(specFiles: string[]): void {
  const distribution: Record<string, Record<OptionalTagKey | 'total', number>> = {};

  for (const filePath of specFiles) {
    for (const t of parseSpecFile(filePath).tests) {
      const fg = fgOf(t);
      distribution[fg] ??= { smoke: 0, release: 0, slow: 0, visual: 0, total: 0 };
      distribution[fg].total++;
      if (t.tags.smoke) distribution[fg].smoke++;
      if (t.tags.release) distribution[fg].release++;
      if (t.tags.slow) distribution[fg].slow++;
      if (t.tags.visual) distribution[fg].visual++;
    }
  }

  printMatrix('Test Distribution by Feature Group and Optional Tag', distribution, [
    { key: 'smoke', label: '@smoke' },
    { key: 'release', label: '@release' },
    { key: 'slow', label: '@slow' },
    { key: 'visual', label: '@type:visual' },
  ], row => row.total);
}

/**
 * Print test files grouped by feature group (a file is listed under each @fg it covers)
 */
function printFileTree(testsDir: string, specFiles: string[]): void {
  const groups: Record<string, Array<{ displayPath: string; count: number }>> = {};

  for (const filePath of specFiles) {
    const displayPath = path.relative(testsDir, filePath).replace(/\.spec\.ts$/, '');
    const fgCounts = new Map<string, number>();
    for (const t of parseSpecFile(filePath).tests) {
      fgCounts.set(fgOf(t), (fgCounts.get(fgOf(t)) ?? 0) + 1);
    }
    if (fgCounts.size === 0) fgCounts.set('unknown', 0);

    for (const [fg, count] of fgCounts) {
      (groups[fg] ??= []).push({ displayPath, count });
    }
  }

  console.log('📁 Test Files by Feature Group\n');
  for (const feature of Object.keys(groups).sort()) {
    console.log(`  ${feature}/`);
    for (const { displayPath, count } of groups[feature].sort((a, b) => a.displayPath.localeCompare(b.displayPath))) {
      console.log(`    ${displayPath} (${count})`);
    }
    console.log();
  }
}

// ── @tid auto-assignment ──────────────────────────────────────────────────────

/**
 * Insert a new tag string into a captured tag array, preserving formatting.
 * Handles both single-line (tag: ['a', 'b']) and multi-line arrays.
 */
function insertIntoTagArray(prefix: string, tagContent: string, closingBracket: string, newTag: string): string {
  const isMultiLine = tagContent.includes('\n');
  if (isMultiLine) {
    const itemIndentMatch = tagContent.match(/\n([ \t]+)/);
    const itemIndent = itemIndentMatch ? itemIndentMatch[1] : '    ';
    const closingIndentMatch = tagContent.match(/\n([ \t]*)$/);
    const closingIndent = closingIndentMatch ? closingIndentMatch[1] : '  ';
    const body = tagContent.trimEnd();
    const needsComma = body.length > 0 && !body.endsWith(',');
    return `${prefix}${body}${needsComma ? ',' : ''}\n${itemIndent}${newTag},\n${closingIndent}${closingBracket}`;
  }
  const trimmed = tagContent.trimEnd();
  if (trimmed.length === 0) return `${prefix}${newTag}${closingBracket}`;
  return `${prefix}${trimmed}${trimmed.endsWith(',') ? ' ' : ', '}${newTag}${closingBracket}`;
}

/**
 * Auto-assign @tid tags to tests that are missing them.
 * Finds the current max @tid number across the suite and assigns max+1, max+2… to each test call
 * that lacks one (and is not covered by a describe block carrying a @tid). Existing @tid tags are
 * never changed. Idempotent when all tests have a @tid.
 *
 * Three patterns handled:
 *   Case 1 — test() with its own tag array:   appends '@tid:NNNN' to the array.
 *   Case 2 — test() with no options object:   adds { tag: ['@tid:NNNN'] } before `async`.
 *   Case 3 — test() with an empty `{}`:        replaces it with { tag: ['@tid:NNNN'] }.
 *
 * Note: tests generated by a for-loop share one source call and therefore one @tid.
 */
function assignMissingTids(testsDir: string, specFiles: string[]): void {
  const existingTids = new Set<number>();
  for (const filePath of specFiles) {
    for (const m of fs.readFileSync(filePath, 'utf-8').matchAll(/@tid:(\d+)/g)) {
      existingTids.add(parseInt(m[1], 10));
    }
  }

  let nextTid = existingTids.size > 0 ? Math.max(...existingTids) + 1 : 1;
  let totalAdded = 0;
  const newTidTag = () => {
    const tag = `'@tid:${String(nextTid).padStart(4, '0')}'`;
    nextTid++;
    totalAdded++;
    return tag;
  };

  console.log('\n🔢 Assigning missing @tid tags\n');

  for (const filePath of specFiles) {
    let content = fs.readFileSync(filePath, 'utf-8');
    const before = content;

    // Describe blocks that already carry a @tid — their child tests don't need their own
    const describeWithTid: number[] = [];
    const dRe = describeTagRegex();
    let dm: RegExpExecArray | null;
    while ((dm = dRe.exec(content)) !== null) {
      if (/@tid:/.test(dm[1])) describeWithTid.push(dm.index);
    }
    // Offsets shift as tags are inserted, but only after the insertion point — describe blocks
    // always precede the tests they cover, so `pos < offset` stays correct.
    const coveredByDescribeWithTid = (offset: number): boolean => describeWithTid.some(pos => pos < offset);

    // Case 1: test() with its own tag array
    content = content.replace(
      new RegExp(`(${TEST_CALL}${STR}\\s*,\\s*\\{[\\s\\S]*?tag\\s*:\\s*\\[)([\\s\\S]*?)(\\])`, 'g'),
      (fullMatch: string, prefix: string, tagContent: string, closingBracket: string, offset: number) => {
        if (/@tid:/.test(tagContent) || coveredByDescribeWithTid(offset)) return fullMatch;
        return insertIntoTagArray(prefix, tagContent, closingBracket, newTidTag());
      },
    );

    // Case 2: test('name', async ...)
    content = content.replace(
      new RegExp(`(${TEST_CALL}${STR}\\s*)(,\\s*async\\b)`, 'g'),
      (fullMatch: string, testPrefix: string, asyncPart: string, offset: number) => {
        if (coveredByDescribeWithTid(offset)) return fullMatch;
        return `${testPrefix}, { tag: [${newTidTag()}] }${asyncPart}`;
      },
    );

    // Case 3: test('name', {}, async ...)
    content = content.replace(
      new RegExp(`(${TEST_CALL}${STR}\\s*,\\s*)(\\{\\s*\\})(,\\s*async\\b)`, 'g'),
      (fullMatch: string, prefix: string, _emptyObj: string, asyncPart: string, offset: number) => {
        if (coveredByDescribeWithTid(offset)) return fullMatch;
        return `${prefix}{ tag: [${newTidTag()}] }${asyncPart}`;
      },
    );

    if (content !== before) {
      fs.writeFileSync(filePath, content);
      console.log(`  ✏️  ${path.relative(testsDir, filePath)}`);
    }
  }

  if (totalAdded > 0) {
    console.log(`\n  ✅ Assigned ${totalAdded} new @tid tag(s)\n`);
  } else {
    console.log('  ✅ All tests already have @tid tags\n');
  }
}

// ── Tag validation ────────────────────────────────────────────────────────────

interface TestIssue {
  file: string;
  testName: string;
  errors: string[];
}

/**
 * Validates the required tags of every test. Returns the number of tests with issues.
 */
function validateTags(testsDir: string, specFiles: string[]): number {
  const issues: TestIssue[] = [];
  const tidOccurrences = new Map<string, Array<{ file: string; testName: string }>>();
  const trackTid = (tid: string, file: string, testName: string) => {
    if (!tidOccurrences.has(tid)) tidOccurrences.set(tid, []);
    tidOccurrences.get(tid)!.push({ file, testName });
  };

  for (const filePath of specFiles) {
    const relativePath = path.relative(testsDir, filePath).replace(/\.spec\.ts$/, '');
    const { describes, tests } = parseSpecFile(filePath);

    // A describe-level @tid counts as one occurrence (it covers all its child tests)
    for (const d of describes) {
      for (const tid of d.tids) trackTid(tid, relativePath, '[describe]');
    }

    for (const t of tests) {
      const errors: string[] = [];
      const { fgs, levels, tids, fmaps, visual } = t.tags;

      if (fgs.length === 0) errors.push('missing @fg tag');
      else if (fgs.length > 1) errors.push(`has ${fgs.length} @fg tags (only 1 allowed)`);

      if (levels.length > 1) errors.push(`has ${levels.length} @level tags (only 1 allowed)`);
      else if (levels.length === 1 && !VALID_LEVELS.includes(levels[0])) {
        errors.push(`invalid @level:${levels[0]} (expected one of: ${VALID_LEVELS.join(', ')})`);
      } else if (levels.length === 0 && !visual) errors.push('missing @level tag');

      if (tids.length === 0) errors.push('missing @tid tag');
      else if (tids.length > 1) errors.push(`has ${tids.length} @tid tags (only 1 allowed)`);
      else if (!/^\d{4}$/.test(tids[0])) errors.push(`invalid @tid:${tids[0]} (expected 4 digits, e.g. @tid:0042)`);

      // Inherited @tid already tracked with its describe block
      for (const tid of t.ownTids) trackTid(tid, relativePath, t.name);

      if (fmaps.length === 0) errors.push('missing @fmap tag');
      for (const fmap of fmaps) {
        if (!/^f\d{2}t\d{3}$/.test(fmap)) errors.push(`invalid @fmap:${fmap} (expected fNNtNNN, e.g. @fmap:f01t001)`);
      }

      if (errors.length > 0) issues.push({ file: relativePath, testName: t.name, errors });
    }
  }

  for (const [tid, occurrences] of [...tidOccurrences.entries()].sort()) {
    if (occurrences.length > 1) {
      for (const { file, testName } of occurrences) {
        issues.push({ file, testName, errors: [`duplicate @tid:${tid}`] });
      }
    }
  }

  console.log('🔍 Tag Validation\n');

  if (issues.length === 0) {
    console.log('  ✅ All tests have valid tags.\n');
    return 0;
  }

  console.log(`  ❌ Found issues in ${issues.length} test(s):\n`);

  const byFile = new Map<string, TestIssue[]>();
  for (const issue of issues) {
    if (!byFile.has(issue.file)) byFile.set(issue.file, []);
    byFile.get(issue.file)!.push(issue);
  }

  for (const [file, fileIssues] of [...byFile.entries()].sort()) {
    console.log(`  ${file}`);
    for (const { testName, errors } of fileIssues) {
      console.log(`    "${testName}"`);
      for (const error of errors) {
        console.log(`      ✗ ${error}`);
      }
    }
    console.log();
  }

  return issues.length;
}

// ── CI coverage ───────────────────────────────────────────────────────────────

// CI job naming convention: {feature}-ch | {feature}-ml | {feature}-release | {feature}-visual
const JOB_SUFFIX_TO_LEVELS: Record<string, string[]> = {
  ch:      ['critical', 'high'],
  ml:      ['medium', 'low'],
  release: ['release'],
  visual:  ['visual'],
};

// Stage names are also understood, in case a job does not follow the naming convention
const STAGE_TO_LEVELS: Record<string, string[]> = {
  'test-critical-high': ['critical', 'high'],
  'test-medium-low':    ['medium', 'low'],
  'test-release':       ['release'],
  'test-visual':        ['visual'],
};

// Returns the conventional job name expected in .gitlab-ci.yml for an (fg, level) pair
function expectedJobName(fg: string, level: string): string {
  if (level === 'critical' || level === 'high') return `${fg}-ch`;
  if (level === 'medium'   || level === 'low')  return `${fg}-ml`;
  return `${fg}-${level}`;
}

/**
 * Parse .gitlab-ci.yml and extract the (feature group, levels) covered by each concrete job.
 * Feature group: the job's `FEATURE_GROUP` variable, else the job-name prefix.
 * Levels: the job's `stage` (STAGE_TO_LEVELS), else the job-name suffix (JOB_SUFFIX_TO_LEVELS).
 * Simple line-by-line scan — no YAML library needed. Hidden jobs/templates (`.name:`) are skipped.
 */
function parseCiJobs(ciYmlPath: string): Array<{ featureGroup: string; levels: string[] }> {
  const jobs: Array<{ featureGroup: string; levels: string[] }> = [];
  let jobName = '';
  let stage = '';
  let fgVar = '';

  const flush = () => {
    if (jobName) {
      const suffixMatch = /^(.+)-(ch|ml|release|visual)$/.exec(jobName);
      const featureGroup = fgVar || suffixMatch?.[1] || '';
      const levels = STAGE_TO_LEVELS[stage] ?? (suffixMatch ? JOB_SUFFIX_TO_LEVELS[suffixMatch[2]] : []);
      if (featureGroup && levels.length > 0) jobs.push({ featureGroup, levels });
    }
    jobName = stage = fgVar = '';
  };

  for (const line of fs.readFileSync(ciYmlPath, 'utf-8').split('\n')) {
    const jobMatch = /^([a-zA-Z][\w-]*):/.exec(line);
    if (jobMatch) { flush(); jobName = jobMatch[1]; continue; }
    if (/^\S/.test(line)) { flush(); continue; }  // hidden job, anchor or other top-level key

    const stageMatch = /^ {2}stage:\s*["']?([\w-]+)["']?/.exec(line);
    if (stageMatch) { stage = stageMatch[1]; continue; }

    const fgMatch = /^\s+FEATURE_GROUP:\s*["']?(\w+)["']?/.exec(line);
    if (fgMatch) { fgVar = fgMatch[1]; continue; }
  }
  flush();
  return jobs;
}

/**
 * Cross-reference every (@fg, effective level) pair found in tests against CI jobs.
 * Returns the number of combinations that have tests but no CI job to run them.
 */
function validateCiCoverage(testsDir: string, specFiles: string[], ciYmlPath: string): number {
  if (!fs.existsSync(ciYmlPath)) {
    console.log('⚠️  .gitlab-ci.yml not found — skipping CI coverage validation.\n');
    return 0;
  }

  const covered = new Set<string>();
  for (const { featureGroup, levels } of parseCiJobs(ciYmlPath)) {
    for (const level of levels) covered.add(`${featureGroup}:${level}`);
  }

  // @release and @type:visual run in their own jobs, independently of @level
  const testPairs = new Map<string, Set<string>>();
  for (const filePath of specFiles) {
    const displayPath = path.relative(testsDir, filePath);
    for (const t of parseSpecFile(filePath).tests) {
      const fg = fgOf(t);
      if (fg === 'unknown') continue;
      const levels: string[] = [];
      if (t.tags.release) levels.push('release');
      if (t.tags.visual) levels.push('visual');
      if (VALID_LEVELS.includes(levelOf(t))) levels.push(levelOf(t));
      for (const l of levels) {
        const key = `${fg}:${l}`;
        if (!testPairs.has(key)) testPairs.set(key, new Set());
        testPairs.get(key)!.add(displayPath);
      }
    }
  }

  const missing: Array<{ fg: string; level: string; files: string[] }> = [];
  for (const [key, files] of [...testPairs.entries()].sort()) {
    if (!covered.has(key)) {
      const colonIdx = key.indexOf(':');
      missing.push({ fg: key.slice(0, colonIdx), level: key.slice(colonIdx + 1), files: [...files].sort() });
    }
  }

  console.log('🔗 CI Coverage Validation\n');

  if (missing.length === 0) {
    console.log('  ✅ All (@fg, level) combinations have a matching CI job.\n');
    return 0;
  }

  console.log(`  ❌ Found ${missing.length} (@fg, level) combination(s) with no CI job:\n`);
  for (const { fg, level, files } of missing) {
    console.log(`  @fg:${fg} + ${level === 'release' ? '@release' : level === 'visual' ? '@type:visual' : `@level:${level}`}`);
    console.log(`    → add job "${expectedJobName(fg, level)}" to .gitlab-ci.yml`);
    for (const file of files) console.log(`    ${file}`);
    console.log();
  }
  return missing.length;
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  const testsDir = path.join(__dirname, '..', 'tests');

  if (!fs.existsSync(testsDir)) {
    console.error(`❌ Tests directory not found: ${testsDir}`);
    process.exit(1);
  }

  console.log(`🔍 Scanning test files in: ${testsDir} (ignoring: ${IGNORED_DIRS.join(', ')})`);
  const specFiles = findSpecFiles(testsDir);

  assignMissingTids(testsDir, specFiles);

  printFileTree(testsDir, specFiles);
  printLevelTable(specFiles);
  printOptionalTagTable(specFiles);

  const tagIssues = validateTags(testsDir, specFiles);
  const ciGaps = validateCiCoverage(testsDir, specFiles, path.join(__dirname, '..', '..', '.gitlab-ci.yml'));

  if (tagIssues > 0 || ciGaps > 0) process.exit(1);
}

main();
