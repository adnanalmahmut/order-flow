const path = require('node:path');

module.exports = function configureRspack(options) {
  const entry = options.entry;
  // Preserve explicit single-entry invocations (e.g. export-openapi or dev:worker).
  if (typeof entry === 'string' && !entry.endsWith('main.ts')) {
    return options;
  }

  return {
    ...options,
    entry: {
      main: path.resolve(__dirname, 'src/main.ts'),
      'worker.main': path.resolve(__dirname, 'src/worker.main.ts'),
      'messaging.cli': path.resolve(__dirname, 'src/messaging.cli.ts'),
    },
    output: {
      ...options.output,
      filename: '[name].js',
    },
  };
};
