import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    applyPreviewArgs,
    bumpVersionPreviewArgs,
    inspectArgs,
    parseProjectProtocol,
    PreviewExpectation,
    regenerateUuidsPreviewArgs
} from './protocol';
import { ProjectPreviewSession, ProjectPreviewStore } from './previewStore';
import {
    DisposableLike,
    ProjectBusyState,
    ProjectOperation,
    ProjectOperationError,
    ProjectOperationResult,
    ProjectPreviewFile,
    VersionPart
} from './types';

export const MAX_PROJECT_PROTOCOL_BYTES = 16 * 1024 * 1024;
type SpawnFunction = typeof cp.spawn;
type StateListener = (state: ProjectBusyState) => void;

export interface ProjectOperationsServiceOptions {
    readonly executablePath: string;
    readonly spawn?: SpawnFunction;
    readonly exists?: (filePath: string) => boolean;
}

/** Extension-owned, globally single-flight gateway to mcdk's project protocol v1. */
export class ProjectOperationsService implements DisposableLike {
    private readonly executablePath: string;
    private readonly spawnProcess: SpawnFunction;
    private readonly fileExists: (filePath: string) => boolean;
    private readonly listeners = new Set<StateListener>();
    private readonly lastResults = new Map<string, ProjectOperationResult>();
    private readonly dirtyConfigurationSources = new Set<object>();
    private readonly previews = new ProjectPreviewStore();
    private activeOperation?: ProjectOperation;
    private disposed = false;

    constructor(options: ProjectOperationsServiceOptions) {
        this.executablePath = path.resolve(options.executablePath);
        this.spawnProcess = options.spawn ?? cp.spawn;
        this.fileExists = options.exists ?? fs.existsSync;
    }

    public get busy(): boolean {
        return this.activeOperation !== undefined;
    }

    public get operation(): ProjectOperation | undefined {
        return this.activeOperation;
    }

    public get configurationDirty(): boolean {
        return this.dirtyConfigurationSources.size > 0;
    }

    public get available(): boolean {
        return this.fileExists(this.executablePath);
    }

    public get hasPreviewSessions(): boolean {
        return this.previews.size > 0;
    }

    public onDidChangeState(listener: StateListener): DisposableLike {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    public getLastResult(root: string, target?: string): ProjectOperationResult | undefined {
        return this.lastResults.get(projectKey(root, target));
    }

    public getPreviewSession(previewId: string): ProjectPreviewSession | undefined {
        return this.previews.get(previewId);
    }

    public getPreviewFileByDocumentToken(
        documentToken: string,
        fileIndex: number
    ): ProjectPreviewFile | undefined {
        return this.previews.getFileByDocumentToken(documentToken, fileIndex);
    }

    public markPreviewViewed(previewId: string, fileIndex: number): boolean {
        return this.previews.markViewed(previewId, fileIndex);
    }

    public cancelPreview(previewId: string): boolean {
        return this.previews.remove(previewId);
    }

    public setConfigurationDirty(source: object, dirty: boolean): void {
        const changed = dirty
            ? !this.dirtyConfigurationSources.has(source)
            : this.dirtyConfigurationSources.has(source);
        if (!changed) {
            return;
        }
        if (dirty) {
            this.dirtyConfigurationSources.add(source);
        } else {
            this.dirtyConfigurationSources.delete(source);
        }
        this.emitState();
    }

    public inspect(root: string, target?: string): Promise<ProjectOperationResult> {
        return this.execute('inspect', root, target, inspectArgs(root, target), undefined, 'forbidden');
    }

    public async previewRegenerateUuids(
        root: string,
        target?: string
    ): Promise<ProjectPreviewSession> {
        const result = await this.execute(
            'regenerate-uuids',
            root,
            target,
            regenerateUuidsPreviewArgs(root, target),
            undefined,
            'required'
        );
        return this.previews.add(result);
    }

    public async previewBumpVersion(
        root: string,
        part: VersionPart,
        target?: string
    ): Promise<ProjectPreviewSession> {
        const result = await this.execute(
            'bump-version',
            root,
            target,
            bumpVersionPreviewArgs(root, part, target),
            undefined,
            'required'
        );
        return this.previews.add(result);
    }

    public async applyPreview(root: string, previewId: string): Promise<ProjectOperationResult> {
        const session = this.previews.get(previewId);
        if (!session || workspaceKey(session.preview.root) !== workspaceKey(root)) {
            throw new ProjectOperationError('invalid_preview', 'The selected preview is no longer available');
        }
        const input = `${JSON.stringify(session.preview.protocolValue)}\n`;
        if (Buffer.byteLength(input, 'utf8') > MAX_PROJECT_PROTOCOL_BYTES) {
            throw new ProjectOperationError(
                'preview_too_large',
                'The mutation preview exceeded the 16 MiB protocol limit'
            );
        }

        const result = await this.execute(
            'apply-preview',
            root,
            session.preview.target,
            applyPreviewArgs(root),
            input,
            'forbidden'
        );
        this.previews.remove(previewId);
        return result;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.listeners.clear();
        this.dirtyConfigurationSources.clear();
        this.lastResults.clear();
        this.previews.clear();
    }

    private async execute(
        operation: ProjectOperation,
        root: string,
        target: string | undefined,
        args: readonly string[],
        stdin: string | undefined,
        previewExpectation: PreviewExpectation
    ): Promise<ProjectOperationResult> {
        if (this.disposed) {
            throw new ProjectOperationError('backend_unavailable', 'Project operations service is disposed');
        }
        if (!this.available) {
            throw new ProjectOperationError(
                'backend_unavailable',
                `Bundled mcdk executable was not found: ${this.executablePath}`,
                { path: this.executablePath }
            );
        }
        if (this.activeOperation) {
            throw new ProjectOperationError(
                'backend_busy',
                `Another project operation is already running: ${this.activeOperation}`
            );
        }

        const key = projectKey(root, target);
        this.activeOperation = operation;
        this.emitState();
        try {
            const processResult = await this.runProcess(root, args, stdin);
            const result = parseProjectProtocol(
                processResult.stdout,
                operation,
                processResult.exitCode,
                processResult.stderr,
                previewExpectation
            );
            this.lastResults.set(key, result);
            return result;
        } catch (error) {
            if (operation === 'inspect') {
                this.lastResults.delete(key);
            }
            throw error;
        } finally {
            this.activeOperation = undefined;
            this.emitState();
        }
    }

    private runProcess(
        root: string,
        args: readonly string[],
        stdinInput?: string
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return new Promise((resolve, reject) => {
            let child: cp.ChildProcess;
            try {
                child = this.spawnProcess(this.executablePath, [...args], {
                    cwd: root,
                    shell: false,
                    windowsHide: true,
                    stdio: [stdinInput === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
                });
            } catch (error) {
                reject(new ProjectOperationError(
                    'backend_unavailable',
                    `Unable to start bundled mcdk: ${error instanceof Error ? error.message : String(error)}`,
                    { path: this.executablePath, cause: error }
                ));
                return;
            }

            if (!child.stdout || !child.stderr || (stdinInput !== undefined && !child.stdin)) {
                child.kill();
                reject(new ProjectOperationError(
                    'backend_unavailable',
                    'Bundled mcdk did not provide the required protocol pipes',
                    { path: this.executablePath }
                ));
                return;
            }

            const stdout: Buffer[] = [];
            const stderr: Buffer[] = [];
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let settled = false;

            const finishReject = (error: ProjectOperationError): void => {
                if (settled) return;
                settled = true;
                reject(error);
            };

            child.stdout.on('data', (chunk: Buffer | string) => {
                const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                stdoutBytes += bytes.length;
                if (stdoutBytes > MAX_PROJECT_PROTOCOL_BYTES) {
                    child.kill();
                    finishReject(new ProjectOperationError(
                        'protocol_mismatch',
                        'mcdk JSON response exceeded the 16 MiB limit'
                    ));
                    return;
                }
                stdout.push(bytes);
            });
            child.stderr.on('data', (chunk: Buffer | string) => {
                const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (stderrBytes < MAX_PROJECT_PROTOCOL_BYTES) {
                    const remaining = MAX_PROJECT_PROTOCOL_BYTES - stderrBytes;
                    stderr.push(bytes.subarray(0, remaining));
                    stderrBytes += Math.min(bytes.length, remaining);
                }
            });
            child.once('error', error => {
                finishReject(new ProjectOperationError(
                    'backend_unavailable',
                    `Unable to run bundled mcdk: ${error.message}`,
                    { path: this.executablePath, cause: error }
                ));
            });
            child.once('close', code => {
                if (settled) return;
                settled = true;
                resolve({
                    stdout: Buffer.concat(stdout).toString('utf8'),
                    stderr: Buffer.concat(stderr).toString('utf8'),
                    exitCode: code ?? 1
                });
            });

            if (stdinInput !== undefined && child.stdin) {
                // Prevent an early CLI rejection from surfacing as an unhandled EPIPE.
                child.stdin.on('error', () => undefined);
                child.stdin.end(stdinInput, 'utf8');
            }
        });
    }

    private emitState(): void {
        const state: ProjectBusyState = {
            busy: this.activeOperation !== undefined,
            operation: this.activeOperation
        };
        for (const listener of this.listeners) {
            try {
                listener(state);
            } catch (error) {
                console.error('Project operations state listener failed', error);
            }
        }
    }
}

function projectKey(workspaceRoot: string, target?: string): string {
    return `${workspaceKey(workspaceRoot)}\0${workspaceKey(target ?? workspaceRoot)}`;
}

function workspaceKey(workspacePath: string): string {
    const normalized = path.normalize(path.resolve(workspacePath));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
