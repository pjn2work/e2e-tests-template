#!/usr/bin/env ts-node
/**
 * Visual Snapshot Integrity Check
 *
 * Validates that the SNAPSHOTS constants declared at the top of each visual
 * spec file stay in sync with:
 *   1. The toHaveScreenshot() calls inside the same file
 *   2. The actual PNG baseline files on disk (src/snapshots/)
 *
 * Reports three types of issues:
 *   - Orphaned PNGs   : PNG exists on disk but no spec file declares it in SNAPSHOTS
 *   - Missing PNGs    : Declared in SNAPSHOTS but no PNG file on disk (baseline not generated yet)
 *   - Undeclared calls: toHaveScreenshot() uses a string literal instead of a SNAPSHOTS constant
 *   - Unused keys     : A key is in SNAPSHOTS but never referenced by toHaveScreenshot()
 *
 * Usage:
 *   npm run visual:check
 *
 * Exit code:
 *   0 — all checks pass
 *   1 — one or more issues found
 */

import * as fs from 'fs';
import * as path from 'path';

// Mirrors playwright.config.js: snapshotPathTemplate = '{snapshotDir}/{testFileDir}/{arg}-{projectName}{ext}'
const PROJECT_NAME = 'chromium';
const SNAPSHOTS_DIR = path.resolve(__dirname, '..', 'snapshots');
const VISUAL_TESTS_DIR = path.resolve(__dirname, '..', 'tests', 'visual');
const TESTS_BASE_DIR = path.resolve(__dirname, '..', 'tests'); // testDir in playwright.config.js

// ─── Filesystem helpers ───────────────────────────────────────────────────────

function findFiles(dir: string, ext: string): string[] {
    if (!fs.existsSync(dir)) return [];
    const results: string[] = [];
    for (const item of fs.readdirSync(dir)) {
        const full = path.join(dir, item);
        if (fs.statSync(full).isDirectory()) {
            results.push(...findFiles(full, ext));
        } else if (item.endsWith(ext)) {
            results.push(full);
        }
    }
    return results;
}

// ─── Spec file parsing ────────────────────────────────────────────────────────

interface SnapshotsConstant {
    /** key → filename, e.g. { TODO_EMPTY: 'todo-empty.png' } */
    keys: Map<string, string>;
}

/**
 * Extracts the SNAPSHOTS object from a spec file.
 * Returns null if no SNAPSHOTS constant is found.
 */
function parseSnapshotsConstant(content: string): SnapshotsConstant | null {
    // Match: const SNAPSHOTS = { ... } as const;
    const blockMatch = content.match(/const SNAPSHOTS\s*=\s*\{([^}]*)\}\s*as\s*const/s);
    if (!blockMatch) return null;

    const block = blockMatch[1];
    const keys = new Map<string, string>();

    // Extract each key: 'VALUE_NAME': 'filename.png'
    const entryRegex = /(\w+)\s*:\s*['"]([^'"]+\.png)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = entryRegex.exec(block)) !== null) {
        keys.set(m[1], m[2]);
    }

    return { keys };
}

interface ScreenshotCalls {
    /** SNAPSHOTS keys used in toHaveScreenshot(SNAPSHOTS.KEY) calls */
    constantRefs: string[];
    /** Raw string literals used in toHaveScreenshot('literal.png') calls */
    stringLiterals: string[];
}

/**
 * Finds all toHaveScreenshot() calls in a spec file and categorises them.
 */
function parseScreenshotCalls(content: string): ScreenshotCalls {
    const constantRefs: string[] = [];
    const stringLiterals: string[] = [];

    // toHaveScreenshot(SNAPSHOTS.KEY, ...)
    const constRegex = /\.toHaveScreenshot\(\s*SNAPSHOTS\.(\w+)/g;
    let m: RegExpExecArray | null;
    while ((m = constRegex.exec(content)) !== null) {
        constantRefs.push(m[1]);
    }

    // toHaveScreenshot('literal.png', ...) — these should not exist
    const literalRegex = /\.toHaveScreenshot\(\s*['"]([^'"]+\.png)['"]/g;
    while ((m = literalRegex.exec(content)) !== null) {
        stringLiterals.push(m[1]);
    }

    return { constantRefs, stringLiterals };
}

// ─── Path computation ─────────────────────────────────────────────────────────

/**
 * Computes the expected PNG path on disk for a given spec file + snapshot filename.
 *
 * Template: {snapshotDir}/{testFileDir}/{arg}-{projectName}{ext}
 *   testFileDir = path from TESTS_BASE_DIR to spec file's directory
 *   arg         = snapshot filename without extension
 */
function expectedPngPath(specFile: string, snapshotFilename: string): string {
    const testFileDir = path.relative(TESTS_BASE_DIR, path.dirname(specFile));
    const ext = path.extname(snapshotFilename);          // '.png'
    const arg = path.basename(snapshotFilename, ext);    // 'todo-empty'
    return path.join(SNAPSHOTS_DIR, testFileDir, `${arg}-${PROJECT_NAME}${ext}`);
}

// ─── Issue types ──────────────────────────────────────────────────────────────

interface Issue {
    severity: 'error' | 'warning';
    message: string;
}

interface FileReport {
    specFile: string;
    issues: Issue[];
    /** All expected PNG paths derived from SNAPSHOTS (for orphan detection) */
    expectedPngs: Set<string>;
}

// ─── Per-file analysis ────────────────────────────────────────────────────────

function analyseSpecFile(specFile: string): FileReport {
    const content = fs.readFileSync(specFile, 'utf-8');
    const rel = path.relative(process.cwd(), specFile);
    const issues: Issue[] = [];
    const expectedPngs = new Set<string>();

    const snapshots = parseSnapshotsConstant(content);
    const calls = parseScreenshotCalls(content);

    // ── Rule 1: Every spec must declare a SNAPSHOTS constant ──────────────────
    if (!snapshots) {
        if (calls.constantRefs.length > 0 || calls.stringLiterals.length > 0) {
            issues.push({
                severity: 'error',
                message: 'No SNAPSHOTS constant found, but toHaveScreenshot() calls exist.',
            });
        }
        return { specFile: rel, issues, expectedPngs };
    }

    // ── Rule 2: No raw string literals in toHaveScreenshot() ─────────────────
    for (const literal of calls.stringLiterals) {
        issues.push({
            severity: 'error',
            message: `toHaveScreenshot('${literal}') uses a string literal — move it to SNAPSHOTS.`,
        });
    }

    // ── Rule 3: Every SNAPSHOTS key must be used in at least one call ─────────
    for (const [key] of snapshots.keys) {
        if (!calls.constantRefs.includes(key)) {
            issues.push({
                severity: 'warning',
                message: `SNAPSHOTS.${key} is declared but never used in a toHaveScreenshot() call.`,
            });
        }
    }

    // ── Rule 4: Every call must reference a key that exists in SNAPSHOTS ──────
    for (const ref of calls.constantRefs) {
        if (!snapshots.keys.has(ref)) {
            issues.push({
                severity: 'error',
                message: `toHaveScreenshot(SNAPSHOTS.${ref}) — key '${ref}' is not in the SNAPSHOTS constant.`,
            });
        }
    }

    // ── Rule 5: For every SNAPSHOTS value, check whether the PNG exists ───────
    for (const [key, filename] of snapshots.keys) {
        const pngPath = expectedPngPath(specFile, filename);
        expectedPngs.add(pngPath);

        if (!fs.existsSync(pngPath)) {
            issues.push({
                severity: 'warning',
                message: `SNAPSHOTS.${key} ('${filename}') has no baseline PNG.\n` +
                          `    Expected: ${path.relative(process.cwd(), pngPath)}\n` +
                          `    Run: npx playwright test --update-snapshots ${rel}`,
            });
        }
    }

    return { specFile: rel, issues, expectedPngs };
}

// ─── Orphan detection ─────────────────────────────────────────────────────────

function findOrphanedPngs(allExpected: Set<string>): string[] {
    const allOnDisk = findFiles(SNAPSHOTS_DIR, '.png');
    return allOnDisk
        .filter(png => !allExpected.has(png))
        .map(png => path.relative(process.cwd(), png));
}

// ─── Output helpers ───────────────────────────────────────────────────────────

function printIssue(issue: Issue): void {
    const icon = issue.severity === 'error' ? '  ✗' : '  ⚠';
    console.log(`${icon} ${issue.message}`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function main(): void {
    console.log('🔍 Checking visual snapshot integrity...\n');

    const specFiles = findFiles(VISUAL_TESTS_DIR, '.spec.ts');

    if (specFiles.length === 0) {
        console.log('  No visual spec files found under src/tests/visual/');
        process.exit(0);
    }

    console.log(`Found ${specFiles.length} visual spec file(s):`);
    for (const f of specFiles) {
        console.log(`  ${path.relative(process.cwd(), f)}`);
    }
    console.log();

    const reports: FileReport[] = [];
    const allExpectedPngs = new Set<string>();
    let totalIssues = 0;
    let totalErrors = 0;

    for (const specFile of specFiles) {
        const report = analyseSpecFile(specFile);
        reports.push(report);
        for (const png of report.expectedPngs) allExpectedPngs.add(png);
        totalIssues += report.issues.length;
        totalErrors += report.issues.filter(i => i.severity === 'error').length;
    }

    // ── Per-file issues ───────────────────────────────────────────────────────
    for (const report of reports) {
        if (report.issues.length === 0) continue;
        console.log(`${report.specFile}`);
        for (const issue of report.issues) {
            printIssue(issue);
        }
        console.log();
    }

    // ── Orphaned PNGs ─────────────────────────────────────────────────────────
    const orphans = findOrphanedPngs(allExpectedPngs);
    if (orphans.length > 0) {
        totalIssues += orphans.length;
        totalErrors += orphans.length;
        console.log(`Orphaned PNG files (on disk but not declared in any SNAPSHOTS constant):`);
        for (const png of orphans) {
            console.log(`  ✗ ${png}`);
        }
        console.log(`  → Delete these files or add them back to a SNAPSHOTS constant.`);
        console.log();
    }

    // ── Summary ───────────────────────────────────────────────────────────────
    if (totalIssues === 0) {
        console.log('✅ All snapshot checks passed. No orphans, no missing baselines.');
        process.exit(0);
    }

    const warnings = totalIssues - totalErrors;
    const parts: string[] = [];
    if (totalErrors > 0) parts.push(`${totalErrors} error(s)`);
    if (warnings > 0) parts.push(`${warnings} warning(s)`);

    console.log(`❌ Found ${parts.join(', ')} across ${specFiles.length} spec file(s).`);

    if (totalErrors > 0) {
        process.exit(1);
    }

    // Warnings only (e.g. missing baselines) — exit 0 so CI doesn't block on first run
    process.exit(0);
}

main();
