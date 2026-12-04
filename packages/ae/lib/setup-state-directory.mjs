import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertExternalStateHome } from '../corpus/hooks/lib/project-authority.mjs';
import { readStateDirectorySetting, STATE_DIRECTORY_FILE, validateStateDirectory } from '../corpus/hooks/lib/runtime-identity.mjs';
import { writeFileContained } from './fs-safe.mjs';
import { acquireFileLock, releaseFileLock } from './file-lock.mjs';
import { initializeTrustStore } from './trust.mjs';

function fail(message) {
  return Object.assign(new Error(message), { code: 'E_STATE_DIRECTORY', exit: 2 });
}

function checkWritableDestination(directory) {
  let existing = directory;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  try { fs.accessSync(existing, fs.constants.W_OK); }
  catch { throw fail(`AE state directory cannot be created or written: ${directory}`); }
}

function setupWorkspace(workspace, explicit) {
  if (explicit) return workspace;
  for (let dir = path.resolve(workspace); ; dir = path.dirname(dir)) {
    if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) return workspace;
    if (path.dirname(dir) === dir) return null;
  }
}

export function withSetupStateDirectory({ directory, workspace, workspaceExplicit, explicitHome, dryRun }, setup) {
  if (!directory) return setup(null);
  directory = validateStateDirectory(path.resolve(directory));
  const project = setupWorkspace(workspace, workspaceExplicit);
  if (project) assertExternalStateHome(project, directory);
  if (explicitHome && path.relative(path.resolve(explicitHome), directory) !== '') {
    throw fail('Select the same directory in --state-directory and --ae-home, or omit --ae-home');
  }

  const user = fs.realpathSync.native(os.homedir());
  const lockPath = path.join(user, '.ae-state.lock');
  let lock;
  if (!dryRun) {
    checkWritableDestination(directory);
    try { lock = acquireFileLock(lockPath); }
    catch { throw fail(`AE state setup could not acquire its lock at ${lockPath}`); }
  }
  try {
    const previous = readStateDirectorySetting(user);
    return setup({
      directory,
      workspace: project,
      status: dryRun ? 'planned' : previous === directory ? 'unchanged' : 'configured',
      publish() {
        if (dryRun) return;
        if (readStateDirectorySetting(user) !== previous) throw fail('AE state directory setting changed during setup');
        validateStateDirectory(directory);
        if (project) assertExternalStateHome(project, directory);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        validateStateDirectory(directory, { mustExist: true });
        // A setup-selected profile owns its approvals even if Copilot retains a legacy store.
        initializeTrustStore(directory);
        if (previous !== directory && !writeFileContained(user, STATE_DIRECTORY_FILE, `${JSON.stringify({ schema: 1, directory })}\n`, { mode: 0o600 })) {
          throw fail(`Could not save the AE state directory setting at ${path.join(user, STATE_DIRECTORY_FILE)}`);
        }
      },
    });
  } finally {
    if (lock) releaseFileLock(lock);
  }
}
