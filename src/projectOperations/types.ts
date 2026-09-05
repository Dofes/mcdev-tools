export type MutationOperation = 'regenerate-uuids' | 'bump-version';

export type ProjectOperation =
    | 'inspect'
    | MutationOperation
    | 'apply-preview';

export type ProjectKind = 'addon' | 'map' | 'pack' | 'unknown';
export type VersionPart = 'patch' | 'minor' | 'major';

export interface ProjectDisplaySummary {
    readonly name?: string;
    readonly kind: ProjectKind;
    readonly behaviorPackCount: number;
    readonly resourcePackCount: number;
    readonly version?: string;
    readonly issues?: readonly string[];
    readonly warnings?: readonly string[];
}

/** Immutable source and proposed contents for an extension-owned preview. */
export interface ProjectPreviewFile {
    readonly path: string;
    readonly before: string;
    readonly after: string;
}

export interface ProjectMutationPreview {
    readonly id: string;
    readonly operation: MutationOperation;
    readonly root: string;
    readonly target?: string;
    readonly versionPart?: VersionPart;
    readonly files: readonly ProjectPreviewFile[];
}

export interface ProjectOperationResult {
    readonly operation: ProjectOperation;
    readonly project?: ProjectDisplaySummary;
    readonly modifiedFiles: readonly string[];
    readonly warnings: readonly string[];
    readonly preview?: ProjectMutationPreview;
}

export interface ProjectOperationErrorShape {
    readonly code: string;
    readonly message: string;
    readonly path?: string;
}

export class ProjectOperationError extends Error {
    public readonly code: string;
    public readonly path?: string;

    constructor(
        code: string,
        message: string,
        options: { path?: string; cause?: unknown } = {}
    ) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = 'ProjectOperationError';
        this.code = code;
        this.path = options.path;
    }
}

export interface ProjectBusyState {
    readonly busy: boolean;
    readonly operation?: ProjectOperation;
}

export interface ManagedModTarget {
    readonly index: number;
    readonly configuredPath: string;
    readonly workspaceRoot: string;
    readonly targetRoot: string;
    readonly label: string;
    readonly external: boolean;
}

export interface DisposableLike {
    dispose(): void;
}
