import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { compareFiles } from '../../utils/fileCompare';
import { runCleanup } from '../../utils/cleanup';

const f1 = path.join(__dirname, '_test_expected.yaml');
const f2 = path.join(__dirname, '_test_actual.yaml');

test.afterEach(async () => {
  await runCleanup('delete temp yaml files', async () => {
    for (const f of [f1, f2]) fs.rmSync(f, { force: true });
  });
});

// file1: patterns — covers all <DONTCARE> wildcard scenarios plus two deliberate mismatches
const file1 = `\
exact_match: Alice
middle_wildcard: "ABC<DONTCARE>XYZ"
start_wildcard: "<DONTCARE>suffix"
end_wildcard: "prefix<DONTCARE>"
full_wildcard: "<DONTCARE>"
empty_match: "ABC<DONTCARE>XYZ"
multi_wildcard: "/a/<DONTCARE>/b/<DONTCARE>/c"
nested:
  name: Alice
  token: "Bearer <DONTCARE>"
items:
  - "item<DONTCARE>"
  - exact
wrong_value: Bob
missing_in_actual: should-fail
`;

// file2: actual values — satisfies all <DONTCARE> patterns; wrong_value and
// missing_in_actual are intentionally wrong to verify diff reporting
const file2 = `\
exact_match: Alice
middle_wildcard: ABCfoo-barXYZ
start_wildcard: anythingsuffix
end_wildcard: prefixanything
full_wildcard: whatever123
empty_match: ABCXYZ
multi_wildcard: /a/foo/b/bar/c
nested:
  name: Alice
  token: Bearer abc123
  role: admin
items:
  - item-one
  - exact
  - extra-ignored
wrong_value: Alice
extra_key: this is ignored
`;

test('compareFiles — DONTCARE wildcards and diff reporting', () => {
  fs.writeFileSync(f1, file1, 'utf-8');
  fs.writeFileSync(f2, file2, 'utf-8');

  const result = compareFiles(f1, f2);

  // DONTCARE fields: no spurious diff expected
  for (const field of ['exact_match', 'middle_wildcard', 'start_wildcard', 'end_wildcard',
    'full_wildcard', 'empty_match', 'multi_wildcard', 'nested', 'items']) {
    expect(result.differences.some(d => d.startsWith(field)), `unexpected diff for "${field}"`).toBe(false);
  }

  // Deliberate mismatches: must be reported
  for (const field of ['wrong_value', 'missing_in_actual']) {
    expect(result.differences.some(d => d.includes(field)), `expected diff for "${field}"`).toBe(true);
  }

  // No surprise diffs beyond the two we planned
  expect(result.differences).toHaveLength(2);
});
