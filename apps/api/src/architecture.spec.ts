import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(process.cwd(), '../..');
const DEPCRUISE_BIN = resolve(
  REPO_ROOT,
  'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
);
const DEPCRUISE_CONFIG = resolve(REPO_ROOT, '.dependency-cruiser.cjs');

interface CruiseViolation {
  from: string;
  to: string;
  rule: { name: string; severity: string };
}

interface CruiseJsonOutput {
  summary: {
    error: number;
    violations: CruiseViolation[];
  };
}

function runDepcruise(
  cwd: string,
  targets: readonly string[],
): CruiseJsonOutput {
  let stdout = '';
  try {
    stdout = execFileSync(
      process.execPath,
      [
        DEPCRUISE_BIN,
        '--config',
        DEPCRUISE_CONFIG,
        '--output-type',
        'json',
        ...targets,
      ],
      {
        cwd,
        encoding: 'utf-8',
        // The JSON report for the whole repository exceeds the 1 MB default.
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (error) {
    const execError = error as { stdout?: string | Buffer };
    if (!execError.stdout) {
      throw error;
    }
    stdout = execError.stdout.toString();
  }
  return JSON.parse(stdout) as CruiseJsonOutput;
}

describe('Architecture boundaries (dependency-cruiser)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createFixtureWorkspace(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'orderflow-arch-'));
    tempDirs.push(root);

    const allFiles: Record<string, string> = {
      'apps/api/tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          target: 'ES2023',
        },
      }),
      ...files,
    };

    for (const [relativePath, content] of Object.entries(allFiles)) {
      const fullPath = join(root, relativePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, 'utf-8');
    }

    return root;
  }

  it('passes with zero violations on the live repository', () => {
    const result = runDepcruise(REPO_ROOT, ['apps/api/src', 'packages']);
    expect(result.summary.violations).toEqual([]);
    expect(result.summary.error).toBe(0);
  });

  it('detects circular dependencies', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/modules/orders/a.ts':
        "import './b.js';\nexport const a = 1;\n",
      'apps/api/src/modules/orders/b.ts':
        "import './a.js';\nexport const b = 2;\n",
    });

    const result = runDepcruise(root, ['apps/api/src']);
    expect(result.summary.violations.map((v) => v.rule.name)).toContain(
      'no-circular',
    );
  });

  it('detects controllers importing repositories or database modules directly', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/infrastructure/database/database.constants.ts':
        "export const POSTGRES_POOL = Symbol('POSTGRES_POOL');\n",
      'apps/api/src/modules/orders/orders.repository.ts':
        'export class OrdersRepository {}\n',
      'apps/api/src/modules/orders/orders.controller.ts': [
        "import './orders.repository.js';",
        "import '../../infrastructure/database/database.constants.js';",
        'export class OrdersController {}',
      ].join('\n'),
    });

    const result = runDepcruise(root, ['apps/api/src']);
    const rules = result.summary.violations.map((v) => v.rule.name);
    expect(rules).toContain('no-controller-direct-repository');
    expect(rules).toContain('no-controller-direct-database');
  });

  it('allows table declarations to reference foreign keys while blocking cross-module repository reads', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/modules/stores/stores.tables.ts':
        'export const stores = {};',
      'apps/api/src/modules/onboarding/onboarding.tables.ts':
        "import '../stores/stores.tables.js';",
      'apps/api/src/modules/onboarding/onboarding.repository.ts':
        "import '../stores/stores.tables.js';",
    });
    const result = runDepcruise(root, ['apps/api/src']);
    expect(result.summary.violations.map((v) => v.from)).toEqual([
      'apps/api/src/modules/onboarding/onboarding.repository.ts',
    ]);
  });

  it('blocks cross-module repository, tables, event handlers, and internal imports while allowing public facades and event contracts', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/modules/catalog/catalog.repository.ts':
        'export class CatalogRepository {}\n',
      'apps/api/src/modules/catalog/catalog.tables.ts':
        'export const catalogItems = {};\n',
      'apps/api/src/modules/catalog/catalog.service.ts':
        'export class CatalogService {}\n',
      'apps/api/src/modules/catalog/catalog.facade.ts':
        'export class CatalogFacade {}\n',
      'apps/api/src/modules/catalog/events/item-updated.event.ts':
        'export interface ItemUpdatedEvent { id: string }\n',
      'apps/api/src/modules/catalog/events/item-updated.handler.ts':
        'export class ItemUpdatedHandler {}\n',
      'apps/api/src/modules/checkout/checkout.service.ts': [
        "import '../catalog/catalog.repository.js';",
        "import '../catalog/catalog.tables.js';",
        "import '../catalog/catalog.service.js';",
        "import '../catalog/events/item-updated.handler.js';",
        "import '../catalog/catalog.facade.js';",
        "import '../catalog/events/item-updated.event.js';",
        'export class CheckoutService {}',
      ].join('\n'),
    });

    const result = runDepcruise(root, ['apps/api/src']);
    const violations = result.summary.violations;

    expect(
      violations.some(
        (v) =>
          v.rule.name === 'no-cross-module-repository' &&
          v.to.endsWith('catalog.repository.ts'),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.rule.name === 'no-cross-module-internals' &&
          v.to.endsWith('catalog.tables.ts'),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.rule.name === 'no-cross-module-internals' &&
          v.to.endsWith('catalog.service.ts'),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.rule.name === 'no-cross-module-internals' &&
          v.to.endsWith('item-updated.handler.ts'),
      ),
    ).toBe(true);
    expect(violations.some((v) => v.to.endsWith('catalog.facade.ts'))).toBe(
      false,
    );
    expect(violations.some((v) => v.to.endsWith('item-updated.event.ts'))).toBe(
      false,
    );
  });

  it('blocks common, config, and infrastructure layers from restricted imports', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/modules/orders/orders.facade.ts':
        'export class OrdersFacade {}\n',
      'apps/api/src/infrastructure/database/database.constants.ts':
        "export const POSTGRES_POOL = Symbol('POSTGRES_POOL');\n",
      'apps/api/src/common/bad-helper.ts':
        "import '../modules/orders/orders.facade.js';\nexport const bad = 1;\n",
      'apps/api/src/infrastructure/mail/bad-adapter.ts':
        "import '../../modules/orders/orders.facade.js';\nexport const bad = 2;\n",
      'apps/api/src/config/bad-module.config.ts':
        "import '../modules/orders/orders.facade.js';\nexport const bad = 3;\n",
      'apps/api/src/config/bad-infra.config.ts':
        "import '../infrastructure/database/database.constants.js';\nexport const bad = 4;\n",
    });

    const result = runDepcruise(root, ['apps/api/src']);
    const rules = result.summary.violations.map((v) => v.rule.name);
    expect(rules).toContain('no-common-to-modules');
    expect(rules).toContain('no-infrastructure-to-modules');
    expect(rules).toContain('no-config-to-modules');
    expect(rules).toContain('no-config-to-infrastructure');
  });

  it('blocks production code from importing test files', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/modules/orders/orders.service.spec.ts':
        'export const fixture = 1;\n',
      'apps/api/src/modules/orders/orders.service.ts':
        "import './orders.service.spec.js';\nexport class OrdersService {}\n",
    });

    const result = runDepcruise(root, ['apps/api/src']);
    expect(result.summary.violations.map((v) => v.rule.name)).toContain(
      'no-prod-to-test',
    );
  });

  it('blocks shared packages from importing app code', () => {
    const root = createFixtureWorkspace({
      'apps/api/src/app.service.ts': 'export class AppService {}\n',
      'packages/shared/src/index.ts':
        "import '../../../apps/api/src/app.service.js';\nexport const leaked = true;\n",
    });

    const result = runDepcruise(root, ['apps/api/src', 'packages']);
    expect(result.summary.violations.map((v) => v.rule.name)).toContain(
      'no-packages-to-apps',
    );
  });
});
