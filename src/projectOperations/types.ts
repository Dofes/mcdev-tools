export const PROJECT_PROTOCOL_VERSION = 1 as const;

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

/** The protocol object is intentionally retained byte-for-byte for apply-preview. */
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
    readonly opaqueApproval: string;
    /** Exact snake_case value received from mcdk and written back to its stdin. */
    readonly protocolValue: Readonly<Record<string, unknown>>;
}

export interface ProjectOperationResult {
    readonly operation: ProjectOperation;
    readonly project?: ProjectDisplaySummary;
    readonly modifiedFiles: readonly string[];
    readonly warnings: readonly string[];
    readonly preview?: ProjectMutationPreview;
    readonly rawProject?: Readonly<Record<string, unknown>>;
}

export interface ProjectOperationErrorShape {
    readonly code: string;
    readonly message: string;
    readonly path?: string;
}

export class ProjectOperationError extends Error {
    public readonly code: string;
    public readonly path?: string;
    public readonly exitCode?: number;

    constructor(
        code: string,
        message: string,
        options: { path?: string; exitCode?: number; cause?: unknown } = {}
    ) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = 'ProjectOperationError';
        this.code = code;
        this.path = options.path;
        this.exitCode = options.exitCode;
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
