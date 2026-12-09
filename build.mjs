import { build } from 'esbuild';
import { ContractError, verify } from './tools/contract/generate.mjs';

// The build checks the pinned contract itself, however it is started. Without it nothing is bundled.
try { verify(); } catch (e) {
  if (!(e instanceof ContractError)) throw e;
  console.error('contract: ' + e.message);
  process.exit(1);
}

await build({
  entryPoints: ['src/worker.mjs'],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  conditions: ['workerd', 'worker', 'browser'],
  minify: true,
  legalComments: 'none',
});
