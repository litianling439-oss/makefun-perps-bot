// Rally Fade Perp Desk — sandbox entrypoint (Node 22, standard library).
//
// The make.fun grader executes this file inside its sandbox and reads
// /output/PREDICTED.json. Live trading never happens here: the desk runs
// node/bot.mjs on the entrant's own machine against predicted.gg, tagging
// every race order mf1.<commit8>.<n>. This entrypoint's single job is to
// surface the bind-by-receipt file committed at the repository root, after
// sanity-checking that it parses and names the bound agent, its bind order
// and the signed receipt. Deterministic: same input, same output bytes.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const bindPath = join(repoDir, 'PREDICTED.json');

if (!existsSync(bindPath)) {
  throw new Error(`bind file missing: ${bindPath}`);
}
const bind = JSON.parse(readFileSync(bindPath, 'utf8'));
for (const field of ['handle', 'order', 'receipt']) {
  if (bind[field] === undefined) {
    throw new Error(`PREDICTED.json lacks the ${field} field`);
  }
}
if (typeof bind.handle !== 'string' || bind.handle.length === 0) {
  throw new Error('PREDICTED.json handle is not a non-empty string');
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(bindPath, join(outputDir, 'PREDICTED.json'));
console.log(`bind receipt for @${bind.handle} copied to ${outputDir}`);
