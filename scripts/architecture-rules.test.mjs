// Proves the frontend dependency-cruiser rules fire, using a throwaway tree
// that mirrors the repository layout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const repo = resolve(import.meta.dirname, '..');
const depcruise = join(repo, 'node_modules/.bin/depcruise');

function violations(files) {
  const dir = mkdtempSync(join(tmpdir(), 'orderflow-arch-'));
  cpSync(
    join(repo, '.dependency-cruiser.cjs'),
    join(dir, '.dependency-cruiser.cjs'),
  );
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { jsx: 'react-jsx', allowJs: true } }),
  );
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), source);
  }
  let output;
  try {
    output = execFileSync(
      depcruise,
      [
        '--config',
        '.dependency-cruiser.cjs',
        '--ts-config',
        'tsconfig.json',
        '--output-type',
        'json',
        ...['apps', 'packages'].filter((d) => existsSync(join(dir, d))),
      ],
      { cwd: dir, encoding: 'utf8' },
    );
  } catch (error) {
    output = error.stdout;
  }
  return JSON.parse(output).summary.violations.map(
    (v) => `${v.rule.name}: ${v.from} -> ${v.to}`,
  );
}

test('applications never import each other', () => {
  const found = violations({
    'apps/admin/src/a.ts': "import '../../merchant/src/b';\n",
    'apps/merchant/src/b.ts': 'export {};\n',
  });
  assert.ok(
    found.some((v) => v.startsWith('web-no-cross-app')),
    found.join('\n'),
  );
});

test('the UI package cannot reach the API client or policy', () => {
  const found = violations({
    'packages/ui/src/x.tsx': "import '../../api-client/src/y';\n",
    'packages/api-client/src/y.ts': 'export {};\n',
  });
  assert.ok(
    found.some((v) => v.startsWith('ui-stays-presentational')),
    found.join('\n'),
  );
});

test('the API client cannot render shared UI', () => {
  const found = violations({
    'packages/api-client/src/y.ts': "import '../../ui/src/x';\n",
    'packages/ui/src/x.tsx': 'export {};\n',
  });
  assert.ok(
    found.some((v) => v.startsWith('api-client-has-no-ui')),
    found.join('\n'),
  );
});

test('features are reached only through their index', () => {
  const found = violations({
    'apps/storefront/src/app/page.tsx':
      "import '../features/cart/components/line';\nimport '../features/cart';\n",
    'apps/storefront/src/features/cart/index.ts':
      "export * from './components/line';\n",
    'apps/storefront/src/features/cart/components/line.tsx':
      "import '../../orders/api/queries';\nimport '../../orders';\nexport {};\n",
    'apps/storefront/src/features/orders/index.ts': 'export {};\n',
    'apps/storefront/src/features/orders/api/queries.ts': 'export {};\n',
    'apps/storefront/src/components/header.tsx':
      "import '../features/orders';\n",
    // server.ts is the second public surface (server-only reads).
    'apps/storefront/src/app/layout.tsx':
      "import '../features/orders/server';\n",
    'apps/storefront/src/features/orders/server.ts': 'export {};\n',
  });
  const rules = found.map((v) => v.split(':')[0]).sort();
  assert.deepEqual(
    rules,
    [
      'web-feature-public-surface',
      'web-no-cross-feature-internals',
      'web-shared-code-below-features',
    ],
    found.join('\n'),
  );
});
