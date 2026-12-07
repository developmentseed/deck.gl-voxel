import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** prepack runs in the package directory; both package builds write their generated files to dist. */
const outputDirectory = 'dist';

const compiler = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
);

rmSync(outputDirectory, { recursive: true, force: true });

execFileSync(process.execPath, [compiler, '--build', '--force'], { stdio: 'inherit' });
