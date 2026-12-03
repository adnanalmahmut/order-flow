const path = require('node:path');
const { DefinePlugin } = require('@rspack/core');
const { version } = require('./package.json');

module.exports = function configureRspack(options) {
  const production = process.env.ORDERFLOW_PRODUCTION_BUILD === 'true';
  const plugins = [
    ...(options.plugins ?? []),
    // Default service.version; ORDERFLOW_RELEASE_VERSION overrides at runtime.
    new DefinePlugin({
      __ORDERFLOW_PRODUCTION_BUILD__: JSON.stringify(production),
      __ORDERFLOW_BUILD_VERSION__: JSON.stringify(
        process.env.ORDERFLOW_BUILD_VERSION || version,
      ),
    }),
  ];

  const entry = options.entry;
  // Preserve explicit single-entry invocations (e.g. export-openapi or dev:worker).
  if (typeof entry === 'string' && !entry.endsWith('main.ts')) {
    return { ...options, plugins };
  }

  return {
    ...options,
    plugins,
    ...(production && {
      devtool: false,
      optimization: {
        ...options.optimization,
        usedExports: true,
        minimize: true,
      },
    }),
    entry: {
      main: path.resolve(__dirname, 'src/main.ts'),
      'worker.main': path.resolve(__dirname, 'src/worker.main.ts'),
      'messaging.cli': path.resolve(__dirname, 'src/messaging.cli.ts'),
    },
    output: {
      ...options.output,
      filename: '[name].js',
      // Application graphs load after telemetry via dynamic import; keep their
      // chunks named so the production layout is inspectable.
      chunkFilename: 'chunks/[name].js',
    },
  };
};
