import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkAncestors } from './fs-safe.mjs';

export function copyDirectorySync(source, target, options = {}) {
  const targetRoot = path.resolve(target);
  const rootDest = fs.lstatSync(targetRoot, { throwIfNoEntry: false });
  if (rootDest?.isSymbolicLink()) {
    throw Object.assign(new Error('cannot copy into a symlinked destination'), { code: 'ELOOP' });
  }
  const userFilter = typeof options.filter === 'function' ? options.filter : null;

  // Node 22's native traversal and overwrite paths mishandle accented Windows names.
  const filter = (from, to) => {
    if (userFilter && !userFilter(from, to)) return false;
    const toFull = path.resolve(to);
    if (toFull !== targetRoot) {
      const parentRel = path.relative(targetRoot, path.dirname(toFull));
      if (assertNoSymlinkAncestors(targetRoot, parentRel) === null) {
        throw Object.assign(new Error('cannot copy through a symlinked destination ancestor'), { code: 'ELOOP' });
      }
    }
    const src = fs.lstatSync(from, { bigint: true });
    const dest = fs.lstatSync(to, { bigint: true, throwIfNoEntry: false });
    if (src.isDirectory() && dest?.isSymbolicLink()) {
      throw Object.assign(new Error('cannot copy directory onto a symlinked destination'), { code: 'ELOOP' });
    }
    if ((options.force ?? true) && src.isFile() && dest) {
      if (src.dev === dest.dev && src.ino === dest.ino) {
        throw Object.assign(new Error('cannot copy a file onto itself'), { code: 'EINVAL' });
      }
      if (!dest.isFile() && !dest.isSymbolicLink()) {
        throw Object.assign(new Error('cannot replace a non-file copy destination'), { code: 'EISDIR' });
      }
      fs.unlinkSync(to);
    }
    return true;
  };
  fs.cpSync(source, target, { ...options, recursive: true, filter });
}
