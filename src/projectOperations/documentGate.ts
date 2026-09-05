import * as path from 'path';

export interface TextDocumentState {
    readonly scheme: string;
    readonly fsPath: string;
    readonly isDirty: boolean;
}

/** Returns dirty, on-disk text documents lexically contained by the first workspace root. */
export function dirtyWorkspaceDocumentPaths(
    workspaceRoot: string,
    documents: readonly TextDocumentState[]
): string[] {
    return dirtyDocumentPathsInRoots([workspaceRoot], documents);
}

/** Includes a selected target even when included_mod_dirs points outside the workspace. */
export function dirtyProjectDocumentPaths(
    workspaceRoot: string,
    targetRoot: string,
    documents: readonly TextDocumentState[]
): string[] {
    return dirtyDocumentPathsInRoots([workspaceRoot, targetRoot], documents);
}

export function dirtyDocumentPathsInRoots(
    roots: readonly string[],
    documents: readonly TextDocumentState[]
): string[] {
    const resolvedRoots = [...new Set(roots.map(root => path.resolve(root)))];
    const dirtyPaths = new Set<string>();
    for (const document of documents) {
        if (document.scheme !== 'file' || !document.isDirty || !document.fsPath) {
            continue;
        }
        const documentPath = path.resolve(document.fsPath);
        if (!resolvedRoots.some(root => isContainedPath(root, documentPath))) {
            continue;
        }
        dirtyPaths.add(documentPath);
    }
    return [...dirtyPaths].sort((left, right) => left.localeCompare(right));
}

export function isContainedPath(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative !== ''
        && relative !== '..'
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative);
}
