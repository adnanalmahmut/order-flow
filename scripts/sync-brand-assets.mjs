// Copies the canonical brand assets (packages/ui/assets) into each
// application's public/brand directory, where Next.js serves them as
// /brand/<file>. The copies are build output and are not committed.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
export const APPS = ['storefront', 'merchant', 'admin'];

export function syncBrandAssets(root = repo) {
  const files = readdirSync(join(root, 'packages/ui/assets'));
  for (const app of APPS) {
    const target = join(root, 'apps', app, 'public/brand');
    mkdirSync(target, { recursive: true });
    for (const file of files)
      copyFileSync(join(root, 'packages/ui/assets', file), join(target, file));
  }
  return files;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.filename)
) {
  syncBrandAssets();
}
