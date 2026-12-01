const TEST_FILE_OR_DIR = [
  '(^|/)tests?/',
  '\\.(spec|test|e2e-spec|integration\\.spec)\\.[cm]?[jt]sx?$',
];

const PUBLIC_MODULE_SURFACE = [
  '^apps/api/src/modules/[^/]+/index\\.ts$',
  '^apps/api/src/modules/[^/]+/[^/]+\\.module\\.ts$',
  '^apps/api/src/modules/[^/]+/[^/]+\\.facade\\.ts$',
  '^apps/api/src/modules/[^/]+/[^/]+\\.contract\\.ts$',
  '^apps/api/src/modules/[^/]+/(public|contracts)/',
  '^apps/api/src/modules/[^/]+/events/.*\\.event\\.ts$',
];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies create tight coupling and break module boundaries.',
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: 'no-prod-to-test',
      severity: 'error',
      comment: 'Production code must never depend on test files or test helpers.',
      from: {
        path: '^(apps|packages)/.*/src/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: TEST_FILE_OR_DIR,
      },
    },
    {
      name: 'no-prod-to-test-libraries',
      severity: 'error',
      comment:
        'Production code must not import test runners or testing utilities (except static OpenAPI exporter stubs).',
      from: {
        path: '^(apps|packages)/.*/src/',
        pathNot: [
          ...TEST_FILE_OR_DIR,
          '^apps/api/src/openapi/export-openapi\\.ts$',
        ],
      },
      to: {
        path: 'node_modules/(vitest|supertest|testcontainers|@testcontainers/|@nestjs/testing)(/|$)',
      },
    },
    {
      name: 'no-packages-to-apps',
      severity: 'error',
      comment: 'Shared packages must remain framework/app-agnostic and never import from apps/*.',
      from: {
        path: '^packages/',
      },
      to: {
        path: ['^apps/', 'node_modules/@app/'],
      },
    },
    {
      name: 'no-common-to-modules',
      severity: 'error',
      comment: 'Shared common utilities must not import business modules.',
      from: {
        path: '^apps/api/src/common/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: '^apps/api/src/modules/',
      },
    },
    {
      name: 'no-common-to-infrastructure',
      severity: 'error',
      comment: 'Shared common primitives must not depend on infrastructure adapters.',
      from: {
        path: '^apps/api/src/common/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: '^apps/api/src/infrastructure/',
      },
    },
    {
      name: 'no-infrastructure-to-modules',
      severity: 'error',
      comment: 'Infrastructure layers must remain independent of business modules.',
      from: {
        path: '^apps/api/src/infrastructure/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: '^apps/api/src/modules/',
      },
    },
    {
      name: 'no-config-to-modules',
      severity: 'error',
      comment: 'Configuration schemas must never depend on business modules.',
      from: {
        path: '^apps/api/src/config/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: '^apps/api/src/modules/',
      },
    },
    {
      name: 'no-config-to-infrastructure',
      severity: 'error',
      comment: 'Configuration schemas must never depend on runtime infrastructure adapters.',
      from: {
        path: '^apps/api/src/config/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: '^apps/api/src/infrastructure/',
      },
    },
    {
      name: 'no-controller-direct-repository',
      severity: 'error',
      comment: 'Controllers must delegate to application services or facades instead of importing repositories.',
      from: {
        path: '\\.controller\\.ts$',
      },
      to: {
        path: '\\.repository\\.ts$',
      },
    },
    {
      name: 'no-controller-direct-database',
      severity: 'error',
      comment: 'Controllers must not access database drivers, Drizzle, or pool tokens directly.',
      from: {
        path: '\\.controller\\.ts$',
      },
      to: {
        path: [
          '^apps/api/src/infrastructure/database/',
          'node_modules/(drizzle-orm|pg|@nestjs/drizzle)(/|$)',
        ],
      },
    },
    {
      name: 'no-cross-module-repository',
      severity: 'error',
      comment: 'Modules must never import repositories owned by another module.',
      from: {
        path: '^apps/api/src/modules/([^/]+)/',
        pathNot: TEST_FILE_OR_DIR,
      },
      to: {
        path: '^apps/api/src/modules/(?!$1/)[^/]+/.*\\.repository\\.ts$',
      },
    },
    {
      name: 'table-cross-module-foreign-keys',
      severity: 'error',
      from: {path: '^apps/api/src/modules/([^/]+)/.*\\.tables\\.ts$'},
      to: {path: '^apps/api/src/modules/(?!$1/)[^/]+/',pathNot: '\\.tables\\.ts$'},
    },
    {
      name: 'no-cross-module-internals',
      severity: 'error',
      comment:
        'Cross-module imports are restricted to public entrypoints (index, *.module, *.facade, *.contract, public/, contracts/, events/).',
      from: {
        path: '^apps/api/src/modules/([^/]+)/',
        pathNot: [...TEST_FILE_OR_DIR, '\\.tables\\.ts$'],
      },
      to: {
        path: '^apps/api/src/modules/(?!$1/)[^/]+/',
        pathNot: PUBLIC_MODULE_SURFACE,
      },
    },
  ],
  options: {
    doNotFollow: {
      path: ['node_modules', 'dist'],
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: 'apps/api/tsconfig.json',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['types', 'import', 'default'],
      mainFields: ['types', 'module', 'main'],
    },
  },
};
