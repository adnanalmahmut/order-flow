import { validateRuntimeEnvironment } from './runtime-config.mjs';
import { loadRuntimeSecrets } from './secret-files.mjs';

const commands = {
  api: './dist/main.js',
  worker: './dist/worker.main.js',
  operator: './dist/messaging.cli.js',
};
const role = process.argv[2];
if (!Object.hasOwn(commands, role)) {
  throw new Error('Expected api, worker or operator');
}

loadRuntimeSecrets(process.env);
validateRuntimeEnvironment(process.env);
// The OCI build version is compiled into the application.
delete process.env.ORDERFLOW_RELEASE_VERSION;
process.argv.splice(2, 1);
await import(commands[role]);
