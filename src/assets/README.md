# Test assets

Files that tests read: data to upload or type in, and the expected content of files the app produces (exports,
reports, downloads).

## Conventions

- One folder per feature group, mirroring `src/tests/e2e/{feature}/`, e.g. `src/assets/example/`.
- Register every file in `AssetFile` in `src/pom/constants.ts`, and never build asset paths in specs or POMs:
  ```typescript
  export const AssetFile = {
    EXAMPLE_TODOS: path.resolve(__dirname, '../../src/assets/example/todos.json'),
  } as const;
  ```
- **Input files** (uploads, data to enter): keep them small and anonymous. No real customer data and no secrets;
  generate test certificates and keys for tests only.
- **Expected files** (exports, downloads): compare them with `compareFiles(expected, actual)` from
  `src/utils/fileCompare.ts`. Write `<DONTCARE>` for values that change on every run (IDs, dates, tokens).
  It matches any substring, so `"ABC<DONTCARE>XYZ"`, `"<DONTCARE>suffix"` and `"<DONTCARE>"` all work.
  Supported formats are JSON, YAML and CSV.
- Save the files the app produces under `testInfo.outputPath(...)`, never in `src/assets/`, so each test run
  writes its own copy and the Playwright report keeps it.

## Examples

| File | Kind | Used by |
|------|------|---------|
| `example/todos.json` | input: todo titles to add | `src/tests/e2e/example/todo-assets.spec.ts` |
| `example/todos-expected.json` | expected: saved todo list, `<DONTCARE>` ids | `src/tests/e2e/example/todo-assets.spec.ts` |

For an upload, the POM calls `await this.inputFile.setInputFiles(AssetFile.X)`. For a download, it saves the
file with `const download = await downloadPromise; await download.saveAs(testInfo.outputPath('export.json'))`,
and the test compares that file against an expected asset.
