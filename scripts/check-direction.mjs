#!/usr/bin/env node
// Rejects physical (left/right) direction utilities and properties in frontend
// sources. Layouts use logical start/end equivalents so direction is never
// baked into components. Usage: check-direction.mjs DIR...
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const EXTENSIONS = new Set(['.ts', '.tsx', '.css']);
const SKIP = new Set([
  'node_modules',
  '.next',
  'generated',
  'storybook-static',
]);

// Tailwind physical utilities, with an optional variant prefix such as md:.
const UTILITY =
  /(?<![\w-])(?:[a-z0-9-]+:)*-?(?:ml|mr|pl|pr|left|right|border-l|border-r|rounded-l|rounded-r|rounded-tl|rounded-tr|rounded-bl|rounded-br|scroll-ml|scroll-mr|scroll-pl|scroll-pr)-[\w./[\]-]+|(?<![\w-])(?:[a-z0-9-]+:)*(?:text-left|text-right|float-left|float-right|clear-left|clear-right|border-l|border-r|rounded-l|rounded-r)(?![\w-])/g;
// CSS physical properties and values.
const CSS =
  /(?:margin|padding|border)-(?:left|right)\s*:|(?<![\w-])(?:left|right)\s*:|text-align\s*:\s*(?:left|right)|float\s*:\s*(?:left|right)/g;
// Lines that must stay physical (for example a progress bar driven by a value)
// opt out explicitly and visibly.
const ALLOW = 'direction-ok';

export function findViolations(path, source) {
  const pattern = extname(path) === '.css' ? CSS : UTILITY;
  const violations = [];
  source.split('\n').forEach((line, index) => {
    if (line.includes(ALLOW)) return;
    for (const match of line.matchAll(pattern)) {
      violations.push({ line: index + 1, text: match[0] });
    }
  });
  return violations;
}

function* files(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (
      EXTENSIONS.has(extname(path)) &&
      !/\.(test|spec|stories)\./.test(entry)
    )
      yield path;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let count = 0;
  for (const dir of process.argv.slice(2)) {
    for (const path of files(dir)) {
      for (const { line, text } of findViolations(
        path,
        readFileSync(path, 'utf8'),
      )) {
        console.error(
          `${relative(process.cwd(), path)}:${line}: physical direction "${text}"; use start/end`,
        );
        count++;
      }
    }
  }
  if (count > 0) process.exit(1);
  console.log('direction check: no physical left/right styles');
}
