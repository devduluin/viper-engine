import fs from 'node:fs';
import path from 'node:path';
import { checkDocs } from './lib/docs.mjs';

const docsDir = path.resolve('docs');
// docs/ is git-ignored except two files tests read (state-transitions, task-dependencies): a fresh checkout has a partial
// docs/ directory, so the check runs only where the working docs set is present.
if (!fs.existsSync(path.join(docsDir, 'development-plan.md'))) {
  console.log('docs: working docs not present, skipping docs check');
  process.exitCode = 0;
} else {
  const errors = checkDocs(process.cwd());
  for (const error of errors) console.error(error);
  console.log(`docs: ${errors.length} violation(s)`);
  process.exitCode = errors.length ? 1 : 0;
}
