import * as path from 'path';
import { ManagedModTarget, ProjectOperationError } from './types';

export interface IncludedModDirectoryObject {
    readonly path?: unknown;
}

/** Resolves a saved included_mod_dirs entry; no path supplied by the Webview is trusted. */
export function resolveManagedModTarget(
    workspaceRoot: string,
    includedModDirs: readonly unknown[] | undefined,
    index: number
): ManagedModTarget {
    if (!Number.isInteger(index) || index < 0 || !includedModDirs || index >= includedModDirs.length) {
        throw new ProjectOperationError(
            'invalid_target',
            'The selected Mod no longer exists in the saved included_mod_dirs configuration'
        );
    }

    const entry = includedModDirs[index];
    const configuredPath = configuredPathFor(entry);
    if (!configuredPath) {
        throw new ProjectOperationError(
            'invalid_target',
            `included_mod_dirs[${index}] does not contain a valid path`
        );
    }

    const resolvedWorkspace = path.resolve(workspaceRoot);
    const targetRoot = path.resolve(resolvedWorkspace, configuredPath);
    return {
        index,
        configuredPath,
        workspaceRoot: resolvedWorkspace,
        targetRoot,
        label: path.basename(targetRoot) || configuredPath,
        external: !isSameOrContainedPath(resolvedWorkspace, targetRoot)
    };
}

function configuredPathFor(entry: unknown): string {
    if (typeof entry === 'string') {
        return entry.trim();
    }
    if (!isRecord(entry)) {
        return '';
    }
    if (!Object.prototype.hasOwnProperty.call(entry, 'path')) {
        // Matches config.cpp item.value("path", "./") and the Webview default.
        return './';
    }
    if (typeof entry.path !== 'string') {
        return '';
    }
    if (entry.path.length === 0) {
        // An explicit empty string resolves to the config root in native code;
        // use its visible Webview spelling instead of retaining an empty label.
        return './';
    }
    return entry.path.trim();
}

export function isSameOrContainedPath(root: string, candidate: string): boolean {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    return relative === ''
        || (relative !== '..'
            && !relative.startsWith(`..${path.sep}`)
            && !path.isAbsolute(relative));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
