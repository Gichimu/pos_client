/**
 * Publishes the print agent into the deployed app, so a till can install and upgrade
 * itself without anyone cloning the repo.
 *
 * Runs automatically before `ng build`.
 */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, 'print-agent');
const target = join(root, 'public', 'print-agent');

const files = [
  'agent.js',
  'package.json',
  'install.ps1',
  'uninstall.ps1',
  'diagnose.ps1',
  'config.example.json',
];

await mkdir(target, { recursive: true });

for (const file of files) {
  await copyFile(join(source, file), join(target, file));
}

const agent = await readFile(join(source, 'agent.js'), 'utf8');
const version = agent.match(/const VERSION = '([^']+)'/)?.[1] ?? '0.0.0';

await writeFile(join(target, 'version.json'), `${JSON.stringify({ version }, null, 2)}\n`, 'utf8');

console.log(`print agent ${version} published to public/print-agent (${files.length} files)`);
