import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { readSource } from './jsonDocument';
import { assertPlainPath, isMissing } from './projectPaths';
import { ProjectOperationError, ProjectPreviewFile } from './types';

interface StagedFile {
    readonly file: ProjectPreviewFile;
    readonly temporary: string;
    readonly backup: string;
    backedUp: boolean;
    installed: boolean;
    probeCreated: boolean;
}
export interface TransactionOptions {
    readonly assertCanWrite?: () => void;
    readonly rename?: typeof fs.rename;
    readonly link?: typeof fs.link;
    readonly beforeCommit?: () => Promise<void>;
}

/** Stage all outputs before replacing any originals. Backups survive a failed rollback. */
export async function commitChanges(
    files: readonly ProjectPreviewFile[],
    options: TransactionOptions = {}
): Promise<readonly string[]> {
    const rename = options.rename ?? fs.rename;
    const link = options.link ?? fs.link;
    const staged: StagedFile[] = [];
    const warnings: string[] = [];
    try {
        for (const file of files) {
            options.assertCanWrite?.();
            await assertSource(file);
            const stat = await fs.lstat(file.path);
            const stem = path.join(path.dirname(file.path), '.' + path.basename(file.path) + '.mcdev-' + randomUUID());
            const item: StagedFile = { file, temporary: stem + '.tmp', backup: stem + '.bak', backedUp: false, installed: false, probeCreated: false };
            const handle = await fs.open(item.temporary, 'wx', stat.mode);
            staged.push(item);
            try {
                await handle.writeFile(file.after, 'utf8');
                await handle.sync();
            } finally { await handle.close(); }
            // Check exclusive installation support before moving any originals.
            await link(item.temporary, item.backup);
            item.probeCreated = true;
            await fs.unlink(item.backup);
            item.probeCreated = false;
        }
        await options.beforeCommit?.();
        // Recheck the entire write set after staging; a later file must not already be stale.
        for (const item of staged) await assertSource(item.file);
        for (const item of staged) {
            options.assertCanWrite?.();
            await assertSource(item.file);
            if (!await absent(item.backup)) throw new Error('Backup path is occupied: ' + item.backup);
            await rename(item.file.path, item.backup);
            item.backedUp = true;
            if (await readSource(item.backup) !== item.file.before) {
                throw new ProjectOperationError('preview_stale', 'A source file changed while being replaced', { path: item.file.path });
            }
            options.assertCanWrite?.();
            if (!await absent(item.file.path)) {
                throw new ProjectOperationError('preview_stale', 'A source path was recreated during the operation', { path: item.file.path });
            }
            // link() fails if another writer recreated the target; rename() would overwrite it.
            await link(item.temporary, item.file.path);
            item.installed = true;
            await fs.unlink(item.temporary);
        }
    } catch (error) {
        const failures: string[] = [];
        for (const item of [...staged].reverse()) {
            if (!item.backedUp) continue;
            try {
                if (item.installed) {
                    await assertPlainPath(item.file.path);
                    if (await readSource(item.file.path) !== item.file.after) {
                        throw new Error('The replacement was edited by another writer');
                    }
                    if (!await absent(item.temporary)) {
                        if (await readSource(item.temporary) !== item.file.after) throw new Error('The staged file changed');
                        await fs.unlink(item.temporary);
                    }
                    await rename(item.file.path, item.temporary);
                    item.installed = false;
                }
                if (!await absent(item.file.path)) throw new Error('The original path is occupied');
                await link(item.backup, item.file.path);
                await fs.unlink(item.backup);
                item.backedUp = false;
            } catch (rollbackError) {
                failures.push(item.file.path + ' (backup: ' + item.backup + '; staged file: ' + item.temporary + '): ' + String(rollbackError));
            }
        }
        for (const item of staged) {
            if (item.probeCreated) await removeTemporary(item.backup, failures);
            if (!item.backedUp) await removeTemporary(item.temporary, failures);
        }
        if (failures.length) {
            throw new ProjectOperationError('rollback_failed',
                'The operation failed. Recovery files were retained; inspect these paths before retrying:\n' + failures.join('\n'),
                { cause: error });
        }
        if (error instanceof ProjectOperationError) throw error;
        throw new ProjectOperationError('io_error', 'Could not apply project changes: ' + String(error), { cause: error });
    }
    for (const item of staged) {
        try { await fs.unlink(item.backup); }
        catch (error) { warnings.push('Changes were applied, but the backup could not be removed: ' + item.backup + ': ' + String(error)); }
    }
    return warnings;
}

async function assertSource(file: ProjectPreviewFile): Promise<void> {
    try {
        await assertPlainPath(file.path);
        const stat = await fs.lstat(file.path);
        if (!stat.isFile() || stat.nlink !== 1 || await readSource(file.path) !== file.before) {
            throw new Error('The source is changed, linked, or is no longer a regular file');
        }
    } catch (error) {
        throw new ProjectOperationError('preview_stale', 'The source file changed; generate a new preview', { path: file.path, cause: error });
    }
}

async function absent(file: string): Promise<boolean> {
    try { await fs.lstat(file); return false; }
    catch (error) { if (isMissing(error)) return true; throw error; }
}

async function removeTemporary(file: string, failures: string[]): Promise<void> {
    try { await fs.unlink(file); }
    catch (error) { if (!isMissing(error)) failures.push('Could not remove temporary file ' + file + ': ' + String(error)); }
}
