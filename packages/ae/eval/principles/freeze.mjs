import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Use only disposable roots. Hash exact bytes, including absolute paths inside generated hooks.
export function fingerprint(root) {
  const files = [];
  function visit(name) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) visit(name ? name + '/' + entry : entry);
    } else if (stat.isFile()) {
      files.push([name, stat.mode & 0o111, digest(readFileSync(path))]);
    } else {
      throw new Error('Unsupported link or special file at ' + path);
    }
  }
  visit('');
  if (!files.length) throw new Error('Empty snapshot');
  return digest(JSON.stringify(files));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Expected one fixture or projection root');
  console.log(fingerprint(process.argv[2]));
}
