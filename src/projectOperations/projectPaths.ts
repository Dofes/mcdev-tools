import * as fs from 'fs/promises';
import * as path from 'path';
import { ProjectOperationError } from './types';

export function pathKey(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function containsPath(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function isMissing(error: unknown): boolean {
    return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

/** Check every component: a regular leaf can still be reached through a junction. */
export async function assertPlainPath(value: string): Promise<void> {
    const resolved = path.resolve(value);
    let current = path.parse(resolved).root;
    for (const part of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        if ((await fs.lstat(current)).isSymbolicLink()) {
            throw new ProjectOperationError('invalid_target', 'Linked paths are not supported: ' + current, { path: current });
        }
    }
}

export async function projectDirectory(value: string): Promise<string> {
    const resolved = path.resolve(value);
    await assertPlainPath(resolved);
    if (!(await fs.lstat(resolved)).isDirectory()) {
        throw new ProjectOperationError('invalid_target', 'The project target must be a directory', { path: resolved });
    }
    return fs.realpath(resolved);
}
