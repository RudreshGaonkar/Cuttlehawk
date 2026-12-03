import * as fs from 'fs';
import * as path from 'path';
import { CONFIG, getContextFeedPath, getMemoryDirPath, getScratchpadPath } from '../config.js';
import { fileVersion, isWorkspacePath, publishAtomic, withAsyncFileLock } from './files.js';

export function withMemoryLock<T>(
  root: string, action: (assertOwner: () => Promise<void>) => T | Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const directory = getMemoryDirPath(root);
  if (!isWorkspacePath(root, directory)) throw new Error('Unsafe memory directory: ' + directory);
  return withAsyncFileLock(path.join(directory, '.memory'), action, signal);
}

/** Keep root copies for verification and rollback, including tracked and divergent files. */
export async function migrateMemory(root: string, report: (message: string) => void, signal?: AbortSignal): Promise<void> {
  await withMemoryLock(root, async (assertMemoryOwner) => {
    const ignore = path.join(getMemoryDirPath(root), '.gitignore');
    const version = fileVersion(ignore);
    const existing = version ? await fs.promises.readFile(ignore, 'utf8') : '';
    const lastPattern = existing.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#')).at(-1);
    if (version && lastPattern !== '*') {
      throw new Error('Existing memory ignore rules must end with *: ' + ignore);
    }
    if (!version) {
      await publishAtomic(ignore, '*\n', async () => {
        await assertMemoryOwner();
        if (fileVersion(ignore)) throw new Error('Memory ignore rules changed during migration.');
      });
    }

    for (const [destination, legacyNames] of [
      [getScratchpadPath(root), [CONFIG.LEGACY_SCRATCHPAD_FILE_NAME]],
      [getContextFeedPath(root), [CONFIG.ROOT_CONTEXT_FEED_FILE_NAME, CONFIG.LEGACY_CONTEXT_FEED_FILE_NAME]],
    ] as const) {
      await withAsyncFileLock(destination, async (assertDestinationOwner) => {
        fileVersion(destination);
        for (const legacyName of legacyNames) {
          const source = path.join(root, legacyName);
          if (!fileVersion(source)) continue;
          await withAsyncFileLock(source, async (assertSourceOwner) => {
            const sourceVersion = fileVersion(source);
            if (!sourceVersion) return;
            const { mtimeMs } = await fs.promises.stat(source);
            const bytes = await fs.promises.readFile(source);
            if (fileVersion(destination)) {
              const current = await fs.promises.readFile(destination);
              if (!bytes.equals(current)) {
                if (destination === getContextFeedPath(root)) {
                  // Graph generation can replace the canonical feed after startup.
                  const backup = destination + '.migration-conflict';
                  if (!fileVersion(backup)) {
                    const destinationMtime = (await fs.promises.stat(destination)).mtimeMs;
                    await publishAtomic(backup, current, assertDestinationOwner, 0o600, destinationMtime / 1000);
                  }
                }
                report('[Cuttlehawk] Memory copies differ. Retained the root copy at ' + source +
                  ' and preserved the canonical contents from ' + destination);
              }
              return;
            }
            await publishAtomic(destination, bytes, async () => {
              await assertMemoryOwner();
              await assertDestinationOwner();
              await assertSourceOwner();
              if (fileVersion(source) !== sourceVersion || fileVersion(destination)) {
                throw new Error('Memory changed during migration: ' + source);
              }
            }, 0o600, mtimeMs / 1000);
            if (!bytes.equals(await fs.promises.readFile(destination))) {
              throw new Error('Could not verify migrated memory: ' + destination);
            }
            report('[Cuttlehawk] Migrated ' + source + ' to ' + destination + '. Retained the root copy.');
          }, signal);
          break;
        }
      }, signal);
    }
  }, signal);
}

export function sweepMemoryCache(root: string): void {
  const directory = getMemoryDirPath(root);
  const cacheEntries = new Set([
    CONFIG.DB_FILE_NAME, CONFIG.DB_FILE_NAME + '.bak', CONFIG.LEGACY_DB_FILE_NAME,
    CONFIG.LEGACY_DB_FILE_NAME + '.bak', CONFIG.VECTOR_INDEX_FILE_NAME,
    'task_progress.json', 'last_diff_audit.md', 'vault.json', 'vault.enc',
  ]);
  for (const entry of fs.readdirSync(directory)) {
    if (cacheEntries.has(entry)) fs.rmSync(path.join(directory, entry), { force: true });
  }
}
