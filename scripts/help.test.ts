import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { headerHelp } from './help.ts';

const here = dirname(fileURLToPath(import.meta.url));

test('headerHelp keeps only the first comment block, also after the imports', () => {
  assert.equal(headerHelp('// One.\n//\n//   node x.ts --a\nimport x from "y";\n// later'), 'One.\n\n  node x.ts --a');
  assert.equal(headerHelp('import x from "y";\n\n// Two.\n// Usage: z\nconst a = 1;\n// later'), 'Two.\nUsage: z');
});

for (const script of ['setup-telegram.ts', 'check-host.ts', 'scan-logs.ts', 'p0-04-report.ts', 'scan-history.ts']) {
  test(`${script} --help prints its usage and exits 0 without doing anything`, () => {
    const result = spawnSync(process.execPath, [join(here, script), '--help'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /node scripts\/|Usage:/);
    assert.doesNotMatch(result.stdout, /scan-history: .*clean|finding\(s\)/);
  });
}
