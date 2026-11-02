import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const DONT_CARE = '<DONTCARE>';

type SupportedFormat = 'json' | 'yaml' | 'csv';

function detectFormat(filePath: string): SupportedFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.yaml' || ext === '.yml') return 'yaml';
  if (ext === '.csv') return 'csv';
  throw new Error(`Unsupported file extension: ${ext}. Use .json, .yaml, .yml, or .csv`);
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '"') {
      i++; // skip opening quote
      let field = '';
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') { field += '"'; i += 2; }
        else if (line[i] === '"') { i++; break; } // closing quote
        else { field += line[i++]; }
      }
      fields.push(field);
      if (line[i] === ',') i++;
    } else {
      const end = line.indexOf(',', i);
      if (end === -1) { fields.push(line.slice(i).trim()); break; }
      else { fields.push(line.slice(i, end).trim()); i = end + 1; }
    }
  }
  return fields;
}

function parseCsv(content: string, hasHeaders = false): Record<string, string>[] {
  const lines = content.split('\n').filter(l => l.trim() !== '');
  if (lines.length === 0) return [];
  if (!hasHeaders) {
    // No header row: columns are keyed by position ("0", "1", …)
    return lines.map(line => Object.fromEntries(parseCsvLine(line).map((v, i) => [String(i), v])));
  }
  const headers = parseCsvLine(lines[0]);
  return lines.slice(1).map(line => {
    const values = parseCsvLine(line);
    return Object.fromEntries(headers.map((h, i) => [h, values[i] ?? '']));
  });
}

function parseFile(filePath: string, formatHint?: SupportedFormat): unknown {
  const content = fs.readFileSync(filePath, 'utf-8');
  const format = formatHint ?? detectFormat(filePath);
  if (format === 'json') return JSON.parse(content);
  if (format === 'yaml') return yaml.load(content);
  return parseCsv(content); // CSV compared without a header row (columns keyed by position)
}

/**
 * Converts a pattern string with <DONT_CARE> wildcards into a RegExp.
 * Each <DONT_CARE> matches any substring, including empty.
 */
function patternToRegex(pattern: string): RegExp {
  const escaped = pattern
    .split(DONT_CARE)
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp('^' + escaped.join('[\\s\\S]*') + '$');
}

function matchesPattern(pattern: string, value: string): boolean {
  if (!pattern.includes(DONT_CARE)) {
    return pattern === value;
  }
  return patternToRegex(pattern).test(value);
}

function deepCompare(expected: unknown, actual: unknown, path: string, diffs: string[]): void {
  if (typeof expected === 'string') {
    if (typeof actual !== 'string') {
      diffs.push(`${path}: type mismatch — expected string, got ${typeof actual} (${JSON.stringify(actual)})`);
    } else if (!matchesPattern(expected, actual)) {
      diffs.push(`${path}: expected "${expected}", got "${actual}"`);
    }
    return;
  }

  if (typeof expected === 'number' || typeof expected === 'boolean' || expected === null) {
    if (expected !== actual) {
      diffs.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
    return;
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      diffs.push(`${path}: expected array, got ${typeof actual}`);
      return;
    }
    if (expected.length > actual.length) {
      diffs.push(`${path}: expected at least ${expected.length} elements, got ${actual.length}`);
      return;
    }
    expected.forEach((item, i) => deepCompare(item, (actual as unknown[])[i], `${path}[${i}]`, diffs));
    return;
  }

  if (typeof expected === 'object') {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
      diffs.push(`${path}: expected object, got ${Array.isArray(actual) ? 'array' : typeof actual}`);
      return;
    }
    const actualObj = actual as Record<string, unknown>;
    for (const key of Object.keys(expected as object)) {
      const childPath = path ? `${path}.${key}` : key;
      if (!(key in actualObj)) {
        diffs.push(`${childPath}: missing in actual`);
      } else {
        deepCompare((expected as Record<string, unknown>)[key], actualObj[key], childPath, diffs);
      }
    }
  }
}

export interface CompareResult {
  match: boolean;
  differences: string[];
}

/**
 * Compares two JSON/YAML/CSV files. Everything in file1 must be present in file2.
 * file2 may have additional keys/values not in file1.
 *
 * Supports <DONT_CARE> wildcards in string values of file1 — each wildcard
 * matches any substring (including empty) in the corresponding file2 value.
 *
 * Pass `actualFormatHint` when the downloaded file has no recognisable extension.
 *
 * @example
 * // file1.yaml: { field: "ABC<DONT_CARE>XYZ" }
 * // file2.yaml: { field: "ABCfoo-barXYZ", extra: 123 }
 * compareFiles('file1.yaml', 'file2.yaml') // → { match: true, differences: [] }
 */
export function compareFiles(file1Path: string, file2Path: string, actualFormatHint?: SupportedFormat): CompareResult {
  const expected = parseFile(file1Path);
  const actual = parseFile(file2Path, actualFormatHint);

  const differences: string[] = [];
  deepCompare(expected, actual, '', differences);

  return { match: differences.length === 0, differences };
}
