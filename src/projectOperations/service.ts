import { dirtyProjectDocumentPaths, TextDocumentState } from './documentGate';
import { commitChanges } from './fileTransaction';
import { PreparedMutation, prepareMutation, sameChanges, sameSnapshot } from './mutations';
import { loadProject, ProjectSnapshot } from './projectModel';
import { pathKey } from './projectPaths';
import { ProjectPreviewSession, ProjectPreviewStore } from './previewStore';
import {
    DisposableLike, ProjectBusyState, ProjectOperation, ProjectOperationError, ProjectOperationResult,
    ProjectPreviewFile, VersionPart
} from './types';

type StateListener = (state: ProjectBusyState) => void;
export interface ProjectOperationsServiceOptions {
    readonly documents?: () => readonly TextDocumentState[];
}

/** One extension-owned service coordinates both the sidebar and standalone panel. */
export class ProjectOperationsService implements DisposableLike {
    private readonly listeners = new Set<StateListener>();
    private readonly lastResults = new Map<string, ProjectOperationResult>();
    private readonly dirtyConfigurationSources = new Set<object>();
    private readonly previews = new ProjectPreviewStore();
    private readonly plans = new Map<string, PreparedMutation>();
    private activeOperation?: ProjectOperation;
    private disposed = false;

    constructor(private readonly options: ProjectOperationsServiceOptions = {}) {}

    public get busy(): boolean { return this.activeOperation !== undefined; }
    public get operation(): ProjectOperation | undefined { return this.activeOperation; }
    public get configurationDirty(): boolean { return this.dirtyConfigurationSources.size > 0; }
    public get hasPreviewSessions(): boolean { return this.previews.size > 0; }

    public onDidChangeState(listener: StateListener): DisposableLike {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    public getLastResult(root: string, target?: string): ProjectOperationResult | undefined {
        return this.lastResults.get(projectKey(root, target));
    }

    public getPreviewSession(previewId: string): ProjectPreviewSession | undefined { return this.previews.get(previewId); }

    public getPreviewFileByDocumentToken(documentToken: string, fileIndex: number): ProjectPreviewFile | undefined {
        return this.previews.getFileByDocumentToken(documentToken, fileIndex);
    }

    public markPreviewViewed(previewId: string, fileIndex: number): boolean { return this.previews.markViewed(previewId, fileIndex); }

    public cancelPreview(previewId: string): boolean {
        this.plans.delete(previewId);
        return this.previews.remove(previewId);
    }

    public setConfigurationDirty(source: object, dirty: boolean): void {
        if (dirty === this.dirtyConfigurationSources.has(source)) return;
        if (dirty) this.dirtyConfigurationSources.add(source);
        else this.dirtyConfigurationSources.delete(source);
        this.emitState();
    }

    public inspect(root: string, target?: string): Promise<ProjectOperationResult> {
        return this.execute('inspect', root, target, async snapshot => this.result('inspect', snapshot));
    }

    public async previewRegenerateUuids(root: string, target?: string): Promise<ProjectPreviewSession> {
        const result = await this.execute('regenerate-uuids', root, target, async snapshot =>
            this.rememberPrepared(prepareMutation(snapshot, 'regenerate-uuids')));
        return this.requirePreview(result.preview!.id);
    }

    public async previewBumpVersion(root: string, part: VersionPart, target?: string): Promise<ProjectPreviewSession> {
        const result = await this.execute('bump-version', root, target, async snapshot =>
            this.rememberPrepared(prepareMutation(snapshot, 'bump-version', part)));
        return this.requirePreview(result.preview!.id);
    }

    public applyPreview(root: string, previewId: string): Promise<ProjectOperationResult> {
        const prepared = this.plans.get(previewId);
        const session = this.previews.get(previewId);
        if (!prepared || !session || pathKey(session.preview.root) !== pathKey(root)) {
            return Promise.reject(new ProjectOperationError('invalid_preview', 'The selected preview is no longer available'));
        }
        return this.execute('apply-preview', root, session.preview.target, async snapshot => {
            if (!sameSnapshot(prepared.snapshot, snapshot)) {
                throw new ProjectOperationError('preview_stale', 'Project files, configuration, or references changed');
            }
            const recomputed = prepareMutation(snapshot, session.preview.operation, session.preview.versionPart, prepared.uuidAssignments);
            if (!sameChanges(prepared.preview.files, recomputed.preview.files)) {
                throw new ProjectOperationError('preview_stale', 'The affected file set or proposed changes changed');
            }
            const warnings = await commitChanges(prepared.preview.files, {
                beforeCommit: async () => {
                    let current: ProjectSnapshot;
                    try { current = await loadProject(snapshot.root, session.preview.target); }
                    catch (error) { throw new ProjectOperationError('preview_stale', 'The project changed during staging', { cause: error }); }
                    if (!sameSnapshot(snapshot, current)) throw new ProjectOperationError('preview_stale', 'Project sources changed during staging');
                },
                assertCanWrite: () => {
                    this.assertMutable(snapshot.root, snapshot.target);
                    if (!this.previews.get(previewId)) {
                        throw new ProjectOperationError('invalid_preview', 'The preview was cancelled before the operation completed');
                    }
                }
            });
            this.cancelPreview(previewId);
            const warningsAfterApply: string[] = [];
            let refreshed: ProjectSnapshot | undefined;
            try { refreshed = await loadProject(snapshot.root, session.preview.target); }
            catch (error) { warningsAfterApply.push('Changes were applied, but the project could not be refreshed: ' + String(error)); }
            return {
                operation: 'apply-preview', project: refreshed?.summary,
                modifiedFiles: prepared.preview.files.map(file => file.path),
                warnings: [...(refreshed?.summary.warnings ?? []), ...warnings, ...warningsAfterApply]
            };
        });
    }

    public dispose(): void {
        this.disposed = true;
        this.listeners.clear();
        this.dirtyConfigurationSources.clear();
        this.lastResults.clear();
        this.previews.clear();
        this.plans.clear();
    }

    private requirePreview(id: string): ProjectPreviewSession {
        const session = this.previews.get(id);
        if (!session) throw new ProjectOperationError('invalid_preview', 'The preview is no longer available');
        return session;
    }

    private rememberPrepared(prepared: PreparedMutation): ProjectOperationResult {
        const result = Object.freeze({ ...this.result(prepared.preview.operation, prepared.snapshot), preview: prepared.preview });
        this.previews.add(result);
        this.plans.set(prepared.preview.id, prepared);
        for (const id of this.plans.keys()) if (!this.previews.get(id)) this.plans.delete(id);
        return result;
    }

    private result(operation: ProjectOperation, snapshot: ProjectSnapshot): ProjectOperationResult {
        return { operation, project: snapshot.summary, modifiedFiles: [], warnings: snapshot.summary.warnings ?? [] };
    }

    private assertMutable(root: string, target: string): void {
        this.assertLive();
        if (this.configurationDirty) throw new ProjectOperationError('configuration_dirty', 'Save .mcdev.json before changing project files');
        const dirty = dirtyProjectDocumentPaths(root, target, this.options.documents?.() ?? []);
        if (dirty.length) {
            throw new ProjectOperationError('documents_dirty', 'Save the project documents before changing project files', { path: dirty[0] });
        }
    }

    private assertLive(): void {
        if (this.disposed) throw new ProjectOperationError('service_disposed', 'Project operations service is disposed');
    }

    private async execute(
        operation: ProjectOperation, root: string, target: string | undefined,
        task: (snapshot: ProjectSnapshot) => Promise<ProjectOperationResult>
    ): Promise<ProjectOperationResult> {
        this.assertLive();
        if (this.busy) throw new ProjectOperationError('busy', 'Another project operation is already running: ' + this.activeOperation);
        if (operation !== 'inspect') this.assertMutable(root, target ?? root);
        const key = projectKey(root, target);
        this.activeOperation = operation;
        this.emitState();
        try {
            let snapshot: ProjectSnapshot;
            try { snapshot = await loadProject(root, target); }
            catch (error) {
                if (operation === 'apply-preview') {
                    throw new ProjectOperationError('preview_stale', 'The project changed; generate a new preview', { cause: error });
                }
                throw error;
            }
            this.assertLive();
            const result = await task(snapshot);
            if (!this.disposed) {
                // Large source/diff snapshots live only in the bounded preview store.
                const { preview: _preview, ...summaryResult } = result;
                this.lastResults.set(key, summaryResult);
            }
            return result;
        } catch (error) {
            if (operation === 'inspect') this.lastResults.delete(key);
            if (error instanceof ProjectOperationError) throw error;
            throw new ProjectOperationError('io_error', 'Could not read project files: ' + String(error), { cause: error });
        } finally {
            this.activeOperation = undefined;
            this.emitState();
        }
    }

    private emitState(): void {
        for (const listener of this.listeners) {
            try { listener({ busy: this.busy, operation: this.activeOperation }); }
            catch (error) { console.error('Project operations state listener failed', error); }
        }
    }
}

function projectKey(root: string, target?: string): string { return pathKey(root) + '\0' + pathKey(target ?? root); }
