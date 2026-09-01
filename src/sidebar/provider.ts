import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import { getNonce } from '../utils';
import { ensureMcdevDirectory } from '../utils/mcdevDirectory';
import { McdevConfigSnapshot, McdevConfigStore } from '../config';
import {
    getGameExecutablePaths,
    isGameExecutableDiscoverySupported
} from '../native/gameDiscovery';
import {
    customSkinLibraryStorageKey,
    loadVanillaSkins,
    parseCustomSkinLibrary,
    readSkinPreview,
    resolveGameExecutablePath
} from '../skins';
import {
    dirtyProjectDocumentPaths,
    isContainedPath,
    ManagedModTarget,
    MutationOperation,
    ProjectDisplaySummary,
    ProjectOperation,
    ProjectOperationError,
    ProjectOperationsService,
    ProjectPreviewSession,
    parseManagedModWebviewMessage,
    planStalePreviewRegeneration,
    previewGenerationIsBlocked,
    resolveManagedModTarget,
    VersionPart
} from '../projectOperations';
import { McdevPreviewDocumentProvider } from '../projectOperations/previewDocumentProvider';
import { CustomSkin } from '../types';

interface ManagedOperationContext {
    readonly workspace: vscode.WorkspaceFolder;
    readonly target: ManagedModTarget;
}

interface ManagedModWebviewState {
    readonly status: 'idle' | 'loading' | 'ready' | 'busy' | 'unavailable' | 'error';
    readonly hasWorkspace: boolean;
    readonly busy: boolean;
    readonly operation?: ProjectOperation;
    readonly managedIndex?: number;
    readonly target?: {
        readonly label: string;
        readonly configuredPath: string;
        readonly resolvedPath: string;
        readonly external: boolean;
    };
    readonly project?: ProjectDisplaySummary;
    readonly preview?: {
        readonly id: string;
        readonly operation: MutationOperation;
        readonly versionPart?: VersionPart;
        readonly files: readonly {
            readonly index: number;
            readonly path: string;
            readonly viewed: boolean;
        }[];
        readonly viewedCount: number;
        readonly unviewedCount: number;
    };
    readonly message?: string;
    readonly errorCode?: string;
    readonly hasUnsavedDocuments?: boolean;
    readonly unsavedDocumentPaths?: readonly string[];
}

/**
 * 侧边栏 Webview 提供者，用于可视化编辑 .mcdev.json
 */
export class McDevToolsSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    private _view?: vscode.WebviewView;
    private _configSubscription?: vscode.Disposable;
    private _reviewProcess?: cp.ChildProcess;
    private _messageSubscription?: vscode.Disposable;
    private _projectSubscription?: { dispose(): void };
    private readonly _configurationDirtySource = {};
    private _documentSubscriptions: vscode.Disposable[] = [];
    private _managedTarget?: ManagedModTarget;
    private _activePreviewId?: string;
    private _saveQueue: Promise<void> = Promise.resolve();
    private _customSkinLibraryQueue: Promise<void> = Promise.resolve();
    private readonly _customSkinLibraries = new Map<string, CustomSkin[]>();
    private _configMessageRevision = 0;
    
    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _configStore: McdevConfigStore,
        private readonly _projectOperations: ProjectOperationsService,
        private readonly _previewDocuments: McdevPreviewDocumentProvider,
        private readonly _workspaceState: vscode.Memento
    ) {}

    public resolveWebviewView(
        webviewView: vscode.WebviewView, 
        _context: vscode.WebviewViewResolveContext, 
        _token: vscode.CancellationToken
    ): void {
        try {
            console.log('McDevToolsSidebarProvider.resolveWebviewView called');
            this._view = webviewView;
            const webview = webviewView.webview;

            this.configureWebview(webview);

            webviewView.webview.html = this.getHtmlForWebview(webview);

            // 立即通知前端已注册
            try { 
                webview.postMessage({ type: 'providerRegistered' }); 
            } catch (e) { 
                console.error('postMessage(providerRegistered) failed', e); 
            }

            this.setupMessageHandler(webview);
            this.setupConfigSubscription(webview);
            this.setupProjectSubscription(webview);
            this.setupDocumentSubscriptions(webview);

            // Clean up watcher when view is disposed
            webviewView.onDidDispose(() => {
                this.dispose();
            });
        } catch (err) {
            console.error('resolveWebviewView top-level error', err);
        }
    }

    public resolveWebviewPanel(panel: vscode.WebviewPanel): void {
        const webview = panel.webview;
        this.configureWebview(webview);
        webview.html = this.getHtmlForWebview(webview);
        this.setupMessageHandler(webview);
        this.setupConfigSubscription(webview);
        this.setupProjectSubscription(webview);
        this.setupDocumentSubscriptions(webview);
        panel.onDidDispose(() => this.dispose());
    }

    public dispose(): void {
        this._messageSubscription?.dispose();
        this._messageSubscription = undefined;
        this._configSubscription?.dispose();
        this._configSubscription = undefined;
        this._projectSubscription?.dispose();
        this._projectSubscription = undefined;
        for (const subscription of this._documentSubscriptions) {
            subscription.dispose();
        }
        this._documentSubscriptions = [];
        this._projectOperations.setConfigurationDirty(this._configurationDirtySource, false);
        if (this._activePreviewId) {
            this._projectOperations.cancelPreview(this._activePreviewId);
            this._activePreviewId = undefined;
        }
        if (this._reviewProcess && !this._reviewProcess.killed) {
            this._reviewProcess.kill();
        }
        this._reviewProcess = undefined;
    }

    private configureWebview(webview: vscode.Webview): void {
        const roots: vscode.Uri[] = [this._extensionUri];
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (workspaceFolder) {
            roots.push(workspaceFolder.uri);
            try {
                const parsed = path.parse(workspaceFolder.uri.fsPath);
                if (parsed.root) {
                    roots.push(vscode.Uri.file(parsed.root));
                }
            } catch {
                // The extension root remains sufficient if the workspace root cannot be parsed.
            }
        }
        webview.options = { enableScripts: true, localResourceRoots: roots };
    }

    /**
     * 设置消息处理器
     */
    private setupMessageHandler(webview: vscode.Webview): void {
        this._messageSubscription?.dispose();
        this._messageSubscription = webview.onDidReceiveMessage(async (msg) => {
            if (await this.handleManagedModWebviewMessage(webview, msg)) {
                return;
            }
            if (msg?.type === 'ready') {
                await this.handleReady(webview);
            } else if (msg?.type === 'save') {
                await this.handleSave(webview, msg.content, msg.requestId);
            } else if (msg?.type === 'browseFolder') {
                await this.handleBrowseFolder(webview, msg.index);
            } else if (msg?.type === 'browseSkin') {
                await this.handleBrowseSkin(webview);
            } else if (msg?.type === 'updateSkinPreview') {
                await this.handleUpdateSkinPreview(webview, msg.path, msg.requestId);
            } else if (msg?.type === 'runGame') {
                await vscode.commands.executeCommand('mcdev-tools.runGame');
            } else if (msg?.type === 'startDebug') {
                await vscode.commands.executeCommand('mcdev-tools.startDebug');
            } else if (msg?.type === 'browseGameExecutable') {
                await this.handleBrowseGameExecutable(webview, msg.currentPath);
            } else if (msg?.type === 'getGameExecutablePaths') {
                await this.handleGetGameExecutablePaths(webview);
            } else if (msg?.type === 'getVanillaSkins') {
                await this.handleGetVanillaSkins(
                    webview,
                    msg.requestId,
                    msg.gameExecutablePath
                );
            } else if (msg?.type === 'setCustomSkins') {
                await this.handleSetCustomSkins(msg.skins);
            } else if (msg?.type === 'openExternal') {
                await this.handleOpenExternal(msg.url);
            } else if (msg?.type === 'runCodeReview') {
                await this.handleCodeReview(webview, msg);
            } else if (msg?.type === 'openReviewReport') {
                await this.handleOpenReviewReport(msg.path);
            } else if (msg?.type === 'openGameDebugger') {
                await vscode.commands.executeCommand('mcdev-tools.openGameDebugger');
            } else if (msg?.type === 'log') {
                const prefix = `[Webview ${msg.level || 'log'}]`;
                if (msg.level === 'error') {
                    console.error(prefix, ...msg.args);
                } else if (msg.level === 'warn') {
                    console.warn(prefix, ...msg.args);
                } else {
                    console.log(prefix, ...msg.args);
                }
            }
        });
    }

    /**
     * 处理 ready 消息
     */
    private async handleReady(webview: vscode.Webview): Promise<void> {
        const configRevision = ++this._configMessageRevision;
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const language = vscode.env.language; // 获取 VS Code 语言设置
        
        if (!workspaceFolder) {
            await webview.postMessage({
                type: 'init',
                content: '{}',
                language,
                configRevision,
                customSkins: [],
                gameExecutableDiscoverySupported: isGameExecutableDiscoverySupported
            });
            await this.postManagedState(webview, {
                status: 'unavailable',
                message: projectText('请先打开工作区。', 'Open a workspace to use project operations.'),
                errorCode: 'no_workspace'
            });
            return;
        }

        try {
            const snapshot = await this._configStore.getSnapshot(workspaceFolder.uri.fsPath);
            this._projectOperations.setConfigurationDirty(
                this._configurationDirtySource,
                !snapshot.exists
            );
            await this.postConfig(webview, workspaceFolder, snapshot, {
                language,
                needsInitialSave: !snapshot.exists,
                configRevision
            });
            await this.postManagedState(webview);
        } catch (e) {
            if (configRevision !== this._configMessageRevision) {
                return;
            }
            await webview.postMessage({
                type: 'init',
                content: '{}',
                error: String(e),
                language,
                configRevision,
                customSkins: [],
                gameExecutableDiscoverySupported: isGameExecutableDiscoverySupported
            });
            await this.postManagedError(webview, toProjectOperationError(e));
        }
    }

    /**
     * 处理 save 消息
     */
    private handleSave(
        webview: vscode.Webview,
        content: string,
        requestId: unknown
    ): Promise<void> {
        const operation = this._saveQueue.then(() => (
            this.performSave(webview, content, requestId)
        ));
        this._saveQueue = operation.catch(error => {
            console.error('Unexpected queued .mcdev.json save failure:', error);
        });
        return operation;
    }

    private async performSave(
        webview: vscode.Webview,
        content: string,
        requestId: unknown
    ): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            vscode.window.showErrorMessage('请先打开工作区以保存 .mcdev.json');
            await webview.postMessage({ type: 'saveFailed', requestId });
            return;
        }
        try {
            await this._configStore.write(workspaceFolder.uri.fsPath, content);
            await webview.postMessage({ type: 'saved', requestId });
            if (this._managedTarget) {
                await this.handleManageMod(webview, this._managedTarget.index);
            } else {
                await this.postManagedState(webview);
            }
            vscode.window.showInformationMessage('.mcdev.json 已保存');
        } catch (e) {
            vscode.window.showErrorMessage(`保存 .mcdev.json 失败: ${e}`);
            await webview.postMessage({ type: 'saveFailed', requestId });
        }
    }

    /**
     * 处理 browseFolder 消息
     */
    private async handleBrowseFolder(webview: vscode.Webview, index: number): Promise<void> {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: '选择 MOD 目录',
            title: '选择 MOD 目录'
        });
        if (result && result.length > 0) {
            webview.postMessage({ 
                type: 'folderSelected', 
                index: index,
                path: result[0].fsPath 
            });
        }
    }

    /**
     * 处理皮肤文件选择
     */
    private async handleBrowseSkin(webview: vscode.Webview): Promise<void> {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: '选择皮肤 PNG 文件',
            title: '选择皮肤 PNG 文件',
            filters: {
                'PNG Images': ['png'],
                'All Files': ['*']
            }
        });

        if (result && result.length > 0) {
            const fileUri = result[0];
            const preview = await readSkinPreview(fileUri.fsPath);

            await webview.postMessage({
                type: 'skinSelected',
                path: fileUri.fsPath,
                previewUri: preview.previewUri,
                errorCode: preview.errorCode
            });
        }
    }

    /**
     * 根据给定路径更新皮肤预览（不修改配置文件）
     */
    private async handleUpdateSkinPreview(
        webview: vscode.Webview,
        skinPath: unknown,
        requestId: unknown
    ): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

        if (typeof skinPath !== 'string' || !skinPath.trim()) {
            await webview.postMessage({ type: 'skinPreview', requestId, previewUri: undefined });
            return;
        }

        let filePath = skinPath.trim();
        if (!path.isAbsolute(filePath)) {
            if (!workspaceFolder) {
                await webview.postMessage({
                    type: 'skinPreview',
                    requestId,
                    previewUri: undefined,
                    errorCode: 'skin_not_found'
                });
                return;
            }
            filePath = path.resolve(workspaceFolder.uri.fsPath, filePath);
        }

        const preview = await readSkinPreview(filePath);
        await webview.postMessage({ type: 'skinPreview', requestId, ...preview });
    }

    /**
     * 处理浏览游戏可执行文件路径
     */
    private async handleBrowseGameExecutable(webview: vscode.Webview, currentPath?: string): Promise<void> {
        let defaultUri: vscode.Uri | undefined;
        if (currentPath && currentPath.trim()) {
            try {
                const parentDir = path.dirname(currentPath.trim());
                if (parentDir && fs.existsSync(parentDir)) {
                    defaultUri = vscode.Uri.file(parentDir);
                }
            } catch {
                // ignore invalid path
            }
        }

        const result = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            defaultUri,
            openLabel: '选择 Minecraft 可执行文件',
            title: '选择 Minecraft.Windows.exe',
            filters: {
                'Executable': ['exe'],
                'All Files': ['*']
            }
        });

        if (result && result.length > 0) {
            webview.postMessage({
                type: 'gameExecutableSelected',
                path: result[0].fsPath
            });
        }
    }

    private async handleGetGameExecutablePaths(webview: vscode.Webview): Promise<void> {
        if (!isGameExecutableDiscoverySupported) {
            return;
        }

        try {
            const paths = await getGameExecutablePaths(this._extensionUri.fsPath);
            await webview.postMessage({ type: 'gameExecutablePaths', paths });
        } catch (error) {
            console.error('Failed to discover game executable paths:', error);
            await webview.postMessage({ type: 'gameExecutablePaths', paths: [] });
        }
    }

    private async handleGetVanillaSkins(
        webview: vscode.Webview,
        requestId: unknown,
        requestedGameExecutablePath: unknown
    ): Promise<void> {
        let resolvedGameExecutablePath = await resolveGameExecutablePath(
            requestedGameExecutablePath
        );

        if (!resolvedGameExecutablePath && isGameExecutableDiscoverySupported) {
            try {
                const discoveredPaths = await getGameExecutablePaths(this._extensionUri.fsPath);
                resolvedGameExecutablePath = await resolveGameExecutablePath(
                    undefined,
                    discoveredPaths
                );
            } catch (error) {
                console.error('Failed to discover a game executable for vanilla skins:', error);
            }
        }

        if (!resolvedGameExecutablePath) {
            await webview.postMessage({
                type: 'vanillaSkins',
                requestId,
                skins: [],
                errorCode: 'game_not_found'
            });
            return;
        }

        const result = await loadVanillaSkins(resolvedGameExecutablePath);
        await webview.postMessage({ type: 'vanillaSkins', requestId, ...result });
    }

    private handleSetCustomSkins(value: unknown): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            return Promise.resolve();
        }
        const workspacePath = workspaceFolder.uri.fsPath;
        const storageKey = customSkinLibraryStorageKey(workspacePath);
        const skins = parseCustomSkinLibrary(value);
        this._customSkinLibraries.set(storageKey, skins);

        const operation = this._customSkinLibraryQueue.then(async () => {
            await this._workspaceState.update(storageKey, skins);
        });
        this._customSkinLibraryQueue = operation.catch(error => {
            console.error('Failed to persist the custom skin library:', error);
        });
        return operation;
    }

    private getCustomSkins(workspacePath: string): CustomSkin[] {
        const storageKey = customSkinLibraryStorageKey(workspacePath);
        const cached = this._customSkinLibraries.get(storageKey);
        if (cached) {
            return cached;
        }
        const skins = parseCustomSkinLibrary(this._workspaceState.get<unknown>(storageKey, []));
        this._customSkinLibraries.set(storageKey, skins);
        return skins;
    }

    private async handleProjectConfigDirty(
        webview: vscode.Webview,
        dirty: unknown
    ): Promise<void> {
        if (typeof dirty !== 'boolean') return;
        this._projectOperations.setConfigurationDirty(this._configurationDirtySource, dirty);
        await this.postManagedState(webview, dirty ? {
            status: 'error',
            message: projectText(
                '请先保存 .mcdev.json，再管理或修改 Mod。',
                'Save .mcdev.json before managing or modifying a Mod.'
            ),
            errorCode: 'configuration_dirty'
        } : {});
    }

    private async handleManageMod(webview: vscode.Webview, indexValue: unknown): Promise<void> {
        const workspace = vscode.workspace.workspaceFolders?.[0];
        if (!workspace) {
            await this.postNoWorkspace(webview);
            return;
        }
        if (!Number.isInteger(indexValue) || (indexValue as number) < 0) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_target',
                projectText('Mod 索引无效。', 'Invalid Mod index.')
            ));
            return;
        }
        if (this._projectOperations.configurationDirty) {
            await this.postManagedError(webview, new ProjectOperationError(
                'configuration_dirty',
                projectText(
                    '请先保存 .mcdev.json；管理目标只按已保存的 included_mod_dirs 解析。',
                    'Save .mcdev.json first; management targets are resolved only from saved included_mod_dirs.'
                )
            ));
            return;
        }

        try {
            const snapshot = await this._configStore.getSnapshot(workspace.uri.fsPath);
            const target = resolveManagedModTarget(
                workspace.uri.fsPath,
                snapshot.config.included_mod_dirs,
                indexValue as number
            );
            assertDirectoryTarget(target.targetRoot);
            this.cancelActivePreview();
            this._managedTarget = target;
            await this.postManagedState(webview, { status: 'loading' });
            const context = await this.requireManagedContext(webview, true);
            if (!context) return;
            const result = await this._projectOperations.inspect(
                context.workspace.uri.fsPath,
                context.target.targetRoot
            );
            await this.postManagedState(webview, { status: 'ready', project: result.project });
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
        }
    }

    private async handleLeaveModManagement(webview: vscode.Webview): Promise<void> {
        this.cancelActivePreview();
        this._managedTarget = undefined;
        await this.postManagedState(webview, { status: 'idle' });
    }

    private async handleRefreshManagedMod(webview: vscode.Webview): Promise<void> {
        const context = await this.requireManagedContext(webview, true);
        if (!context) return;
        try {
            const result = await this._projectOperations.inspect(
                context.workspace.uri.fsPath,
                context.target.targetRoot
            );
            await this.postManagedState(webview, { status: 'ready', project: result.project });
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
        }
    }

    private async handleGenerateUuidPreview(
        webview: vscode.Webview,
        messageDirty: boolean
    ): Promise<void> {
        if (messageDirty) {
            this._projectOperations.setConfigurationDirty(this._configurationDirtySource, true);
        }
        if (previewGenerationIsBlocked(
            this._activePreviewId,
            this._projectOperations.hasPreviewSessions
        )) {
            await this.postManagedError(webview, new ProjectOperationError(
                'preview_active',
                projectText(
                    '已有更改预览；请先应用或取消，不能静默替换。',
                    'A change preview is already active; apply or cancel it before generating another.'
                )
            ));
            return;
        }
        const context = await this.requireManagedContext(webview, true);
        if (!context) return;
        try {
            const session = await this._projectOperations.previewRegenerateUuids(
                context.workspace.uri.fsPath,
                context.target.targetRoot
            );
            if (!this.isCurrentTarget(context.target)) {
                this._projectOperations.cancelPreview(session.preview.id);
                return;
            }
            this._activePreviewId = session.preview.id;
            await this.postManagedState(webview, {
                status: 'ready',
                message: projectText('UUID 更改预览已生成。', 'UUID change preview generated.')
            });
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
        }
    }

    private async handleGenerateVersionPreview(
        webview: vscode.Webview,
        partValue: unknown,
        messageDirty: boolean
    ): Promise<void> {
        if (messageDirty) {
            this._projectOperations.setConfigurationDirty(this._configurationDirtySource, true);
        }
        if (!isVersionPart(partValue)) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_arguments',
                projectText('版本提升类型无效。', 'Invalid version bump part.')
            ));
            return;
        }
        if (previewGenerationIsBlocked(
            this._activePreviewId,
            this._projectOperations.hasPreviewSessions
        )) {
            await this.postManagedError(webview, new ProjectOperationError(
                'preview_active',
                projectText(
                    '已有更改预览；请先应用或取消，不能静默替换。',
                    'A change preview is already active; apply or cancel it before generating another.'
                )
            ));
            return;
        }
        const context = await this.requireManagedContext(webview, true);
        if (!context) return;
        try {
            const session = await this._projectOperations.previewBumpVersion(
                context.workspace.uri.fsPath,
                partValue,
                context.target.targetRoot
            );
            if (!this.isCurrentTarget(context.target)) {
                this._projectOperations.cancelPreview(session.preview.id);
                return;
            }
            this._activePreviewId = session.preview.id;
            await this.postManagedState(webview, {
                status: 'ready',
                message: projectText('版本更改预览已生成。', 'Version change preview generated.')
            });
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
        }
    }

    private async handleOpenPreviewDiff(
        webview: vscode.Webview,
        previewIdValue: unknown,
        fileIndexValue: unknown
    ): Promise<void> {
        if (
            typeof previewIdValue !== 'string'
            || !Number.isInteger(fileIndexValue)
            || fileIndexValue as number < 0
            || previewIdValue !== this._activePreviewId
        ) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_preview',
                projectText('预览文件已失效。', 'The preview file is no longer available.')
            ));
            return;
        }
        const session = this._projectOperations.getPreviewSession(previewIdValue);
        const fileIndex = fileIndexValue as number;
        const file = session?.preview.files[fileIndex];
        if (!session || !file) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_preview',
                projectText('预览文件已失效。', 'The preview file is no longer available.')
            ));
            return;
        }

        try {
            const title = projectText(
                `${displayPreviewPath(file.path, this._managedTarget)}（预览）`,
                `${displayPreviewPath(file.path, this._managedTarget)} (Preview)`
            );
            await vscode.commands.executeCommand(
                'vscode.diff',
                this._previewDocuments.uriFor(session, fileIndex, 'before'),
                this._previewDocuments.uriFor(session, fileIndex, 'after'),
                title,
                { preview: true }
            );
            this._projectOperations.markPreviewViewed(previewIdValue, fileIndex);
            await this.postManagedState(webview);
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
        }
    }

    private async handleCancelPreview(
        webview: vscode.Webview,
        previewIdValue: unknown
    ): Promise<void> {
        if (
            previewIdValue !== undefined
            && (typeof previewIdValue !== 'string' || previewIdValue !== this._activePreviewId)
        ) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_preview',
                projectText('预览已失效。', 'The preview is no longer available.')
            ));
            return;
        }
        this.cancelActivePreview();
        await this.postManagedState(webview, {
            status: this._managedTarget ? 'ready' : 'idle',
            message: projectText('已取消变更。', 'Changes cancelled.')
        });
    }

    private async handleManagedModWebviewMessage(
        webview: vscode.Webview,
        value: unknown
    ): Promise<boolean> {
        const message = parseManagedModWebviewMessage(value);
        if (!message) return false;
        switch (message.type) {
            case 'manageMod':
                await this.handleManageMod(webview, message.index);
                break;
            case 'leaveModManagement':
                await this.handleLeaveModManagement(webview);
                break;
            case 'refreshManagedMod':
                await this.handleRefreshManagedMod(webview);
                break;
            case 'projectConfigDirty':
                await this.handleProjectConfigDirty(webview, message.dirty);
                break;
            case 'generateUuidPreview':
                await this.handleGenerateUuidPreview(webview, message.dirty);
                break;
            case 'generateVersionPreview':
                await this.handleGenerateVersionPreview(webview, message.part, message.dirty);
                break;
            case 'openPreviewDiff':
                await this.handleOpenPreviewDiff(webview, message.previewId, message.fileIndex);
                break;
            case 'cancelPreview':
                await this.handleCancelPreview(webview, message.previewId);
                break;
            case 'approvePreview':
                await this.handleApprovePreview(webview, message.previewId);
                break;
        }
        return true;
    }

    private async handleApprovePreview(
        webview: vscode.Webview,
        previewIdValue: unknown
    ): Promise<void> {
        if (typeof previewIdValue !== 'string' || previewIdValue !== this._activePreviewId) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_preview',
                projectText('预览已失效，请重新生成。', 'The preview expired; generate it again.')
            ));
            return;
        }
        if (!this._projectOperations.getPreviewSession(previewIdValue)) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_preview',
                projectText('预览已失效，请重新生成。', 'The preview expired; generate it again.')
            ));
            return;
        }

        const context = await this.requireManagedContext(webview, true);
        if (!context) return;
        const session = this._projectOperations.getPreviewSession(previewIdValue);
        if (!session || previewIdValue !== this._activePreviewId) {
            await this.postManagedError(webview, new ProjectOperationError(
                'invalid_preview',
                projectText('确认期间预览已失效，请重新生成。', 'The preview expired during confirmation; generate it again.')
            ));
            return;
        }

        try {
            const result = await this._projectOperations.applyPreview(
                context.workspace.uri.fsPath,
                previewIdValue
            );
            this._activePreviewId = undefined;
            await this.postManagedState(webview, {
                status: 'ready',
                project: result.project,
                message: projectText(
                    `已应用全部更改（${result.modifiedFiles.length} 个文件）。`,
                    `Applied the complete change set (${result.modifiedFiles.length} files).`
                )
            });
        } catch (error) {
            const projectError = toProjectOperationError(error);
            if (projectError.code === 'preview_stale') {
                await this.regenerateStalePreview(webview, session);
                return;
            }
            await this.postManagedError(webview, projectError);
        }
    }

    private async regenerateStalePreview(
        webview: vscode.Webview,
        staleSession: ProjectPreviewSession
    ): Promise<void> {
        this._projectOperations.cancelPreview(staleSession.preview.id);
        this._activePreviewId = undefined;
        const freshContext = await this.requireManagedContext(webview, true);
        if (!freshContext) return;
        const plan = planStalePreviewRegeneration(staleSession.preview);
        try {
            const replacement = plan.operation === 'bump-version'
                ? await this._projectOperations.previewBumpVersion(
                    freshContext.workspace.uri.fsPath,
                    plan.versionPart ?? 'patch',
                    freshContext.target.targetRoot
                )
                : await this._projectOperations.previewRegenerateUuids(
                    freshContext.workspace.uri.fsPath,
                    freshContext.target.targetRoot
                );
            if (!this.isCurrentTarget(freshContext.target)) {
                this._projectOperations.cancelPreview(replacement.preview.id);
                return;
            }
            this._activePreviewId = replacement.preview.id;
            await this.postManagedState(webview, {
                status: 'error',
                message: projectText(
                    '源文件已变化，旧预览未应用。已自动生成新预览；请重新查看并再次批准。',
                    'Source files changed, so the old preview was not applied. A new preview was generated; review and approve it again.'
                ),
                errorCode: 'preview_stale'
            });
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
        }
    }

    private async requireManagedContext(
        webview: vscode.Webview,
        requireSavedDocuments: boolean
    ): Promise<ManagedOperationContext | undefined> {
        const workspace = vscode.workspace.workspaceFolders?.[0];
        if (!workspace) {
            await this.postNoWorkspace(webview);
            return undefined;
        }
        if (!this._managedTarget) {
            await this.postManagedError(webview, new ProjectOperationError(
                'no_managed_mod',
                projectText('请先从 included_mod_dirs 选择一个 Mod。', 'Select a Mod from included_mod_dirs first.')
            ));
            return undefined;
        }
        if (this._projectOperations.configurationDirty) {
            await this.postManagedError(webview, new ProjectOperationError(
                'configuration_dirty',
                projectText('请先保存 .mcdev.json。', 'Save .mcdev.json first.')
            ));
            return undefined;
        }
        if (!this._projectOperations.available) {
            await this.postManagedError(webview, new ProjectOperationError(
                'backend_unavailable',
                projectText(
                    '内置 mcdk 不可用，请重新安装或更新扩展。',
                    'The bundled mcdk is unavailable. Reinstall or update the extension.'
                )
            ));
            return undefined;
        }
        if (this._projectOperations.busy) {
            await this.postManagedState(webview, { status: 'busy' });
            return undefined;
        }

        try {
            const snapshot = await this._configStore.getSnapshot(workspace.uri.fsPath);
            const resolved = resolveManagedModTarget(
                workspace.uri.fsPath,
                snapshot.config.included_mod_dirs,
                this._managedTarget.index
            );
            assertDirectoryTarget(resolved.targetRoot);
            if (!this.isCurrentTarget(resolved)) {
                this.cancelActivePreview();
                this._managedTarget = resolved;
                await this.postManagedState(webview, {
                    status: 'error',
                    message: projectText(
                        '已保存的 Mod 路径发生变化，请刷新后继续。',
                        'The saved Mod path changed; refresh before continuing.'
                    ),
                    errorCode: 'target_changed'
                });
                return undefined;
            }
        } catch (error) {
            await this.postManagedError(webview, toProjectOperationError(error));
            return undefined;
        }

        const unsavedDocumentPaths = this.currentUnsavedDocumentPaths(
            workspace.uri.fsPath,
            this._managedTarget.targetRoot
        );
        if (requireSavedDocuments && unsavedDocumentPaths.length > 0) {
            await this.postManagedState(webview, {
                status: 'error',
                message: projectText(
                    '请先保存工作区和当前 Mod 目录中的所有文件。',
                    'Save every file in the workspace and the current Mod directory first.'
                ),
                errorCode: 'unsaved_documents'
            });
            return undefined;
        }
        return { workspace, target: this._managedTarget };
    }

    private async postManagedError(
        webview: vscode.Webview,
        error: ProjectOperationError
    ): Promise<void> {
        const unavailable = error.code === 'backend_unavailable' || error.code === 'protocol_mismatch';
        await this.postManagedState(webview, {
            status: unavailable ? 'unavailable' : (error.code === 'backend_busy' ? 'busy' : 'error'),
            message: error.message,
            errorCode: error.code
        });
    }

    private async postNoWorkspace(webview: vscode.Webview): Promise<void> {
        await this.postManagedState(webview, {
            status: 'unavailable',
            message: projectText('请先打开工作区。', 'Open a workspace to manage Mods.'),
            errorCode: 'no_workspace'
        });
    }

    private async postManagedState(
        webview: vscode.Webview,
        overrides: Partial<ManagedModWebviewState> = {}
    ): Promise<void> {
        const workspace = vscode.workspace.workspaceFolders?.[0];
        const target = this._managedTarget;
        let session = this._activePreviewId
            ? this._projectOperations.getPreviewSession(this._activePreviewId)
            : undefined;
        if (this._activePreviewId && !session) {
            this._activePreviewId = undefined;
            session = undefined;
        }
        const unsavedDocumentPaths = workspace
            ? this.currentUnsavedDocumentPaths(workspace.uri.fsPath, target?.targetRoot)
            : [];
        const project = workspace && target
            ? this.currentProject(workspace.uri.fsPath, target.targetRoot)
            : undefined;
        const defaultStatus: ManagedModWebviewState['status'] = this._projectOperations.busy
            ? 'busy'
            : (!workspace
                ? 'unavailable'
                : (!target
                    ? 'idle'
                    : (!this._projectOperations.available
                        ? 'unavailable'
                        : (project ? 'ready' : 'loading'))));
        const state: ManagedModWebviewState = {
            status: defaultStatus,
            hasWorkspace: workspace !== undefined,
            busy: this._projectOperations.busy,
            operation: this._projectOperations.operation,
            managedIndex: target?.index,
            target: target ? {
                label: target.label,
                configuredPath: target.configuredPath,
                resolvedPath: target.targetRoot,
                external: target.external
            } : undefined,
            project,
            preview: session ? previewState(session, target) : undefined,
            hasUnsavedDocuments: unsavedDocumentPaths.length > 0,
            unsavedDocumentPaths,
            ...overrides
        };
        await webview.postMessage({ type: 'managedModState', state });
    }

    private currentProject(
        workspacePath: string,
        targetPath: string
    ): ProjectDisplaySummary | undefined {
        return this._projectOperations.getLastResult(workspacePath, targetPath)?.project;
    }

    private currentUnsavedDocumentPaths(
        workspacePath: string,
        targetPath: string = workspacePath
    ): string[] {
        const paths = dirtyProjectDocumentPaths(
            workspacePath,
            targetPath,
            vscode.workspace.textDocuments.map(document => ({
                scheme: document.uri.scheme,
                fsPath: document.uri.fsPath,
                isDirty: document.isDirty
            }))
        );
        if (this._projectOperations.configurationDirty) {
            paths.push(path.join(workspacePath, '.mcdev.json'));
        }
        return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
    }

    private cancelActivePreview(): void {
        if (this._activePreviewId) {
            this._projectOperations.cancelPreview(this._activePreviewId);
            this._activePreviewId = undefined;
        }
    }

    private isCurrentTarget(target: ManagedModTarget): boolean {
        return this._managedTarget?.index === target.index
            && normalizeWorkspacePath(this._managedTarget.targetRoot) === normalizeWorkspacePath(target.targetRoot)
            && normalizeWorkspacePath(this._managedTarget.workspaceRoot) === normalizeWorkspacePath(target.workspaceRoot);
    }

    private setupProjectSubscription(webview: vscode.Webview): void {
        this._projectSubscription?.dispose();
        this._projectSubscription = this._projectOperations.onDidChangeState(() => {
            void this.postManagedState(webview).catch(error => {
                console.error('Unable to post shared managed Mod operation state', error);
            });
        });
    }

    private setupDocumentSubscriptions(webview: vscode.Webview): void {
        for (const subscription of this._documentSubscriptions) subscription.dispose();
        this._documentSubscriptions = [];

        const refreshIfRelevantDocument = (document: vscode.TextDocument): void => {
            const workspace = vscode.workspace.workspaceFolders?.[0];
            if (!workspace || document.uri.scheme !== 'file') return;
            const targetPath = this._managedTarget?.targetRoot;
            if (
                !isContainedPath(workspace.uri.fsPath, document.uri.fsPath)
                && (!targetPath || !isContainedPath(targetPath, document.uri.fsPath))
            ) {
                return;
            }
            void this.postManagedState(webview).catch(error => {
                console.error('Unable to refresh unsaved managed Mod document state', error);
            });
        };

        this._documentSubscriptions.push(
            vscode.workspace.onDidOpenTextDocument(refreshIfRelevantDocument),
            vscode.workspace.onDidChangeTextDocument(event => refreshIfRelevantDocument(event.document)),
            vscode.workspace.onDidSaveTextDocument(refreshIfRelevantDocument),
            vscode.workspace.onDidCloseTextDocument(refreshIfRelevantDocument)
        );
    }

    /**
     * 打开外部链接
     */
    private async handleOpenExternal(url: string | undefined): Promise<void> {
        if (!url || typeof url !== 'string') {
            return;
        }

        const uri = vscode.Uri.parse(url);
        if (uri.scheme === 'https' || uri.scheme === 'http') {
            await vscode.env.openExternal(uri);
        }
    }

    private async handleCodeReview(webview: vscode.Webview, message: any): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const targetId = typeof message?.targetId === 'string' ? message.targetId : '';
        const sendStatus = (status: string, extra: Record<string, unknown> = {}) => {
            webview.postMessage({ type: 'codeReviewStatus', targetId, status, ...extra });
        };

        if (!workspaceFolder || !targetId || typeof message?.targetPath !== 'string') {
            sendStatus('error');
            vscode.window.showErrorMessage('无法启动代码诊断：工作区或目标路径无效。');
            return;
        }

        if (this._reviewProcess && !this._reviewProcess.killed) {
            sendStatus('error');
            vscode.window.showWarningMessage('已有代码诊断任务正在运行。');
            return;
        }

        const workspacePath = workspaceFolder.uri.fsPath;
        const targetPath = path.isAbsolute(message.targetPath)
            ? path.resolve(message.targetPath)
            : path.resolve(workspacePath, message.targetPath);
        const executablePath = vscode.Uri.joinPath(
            this._extensionUri,
            'bin',
            'mcdk-python-review.exe'
        ).fsPath;
        const reportDirectory = path.resolve(workspacePath, '.mcdev', 'reviews');
        const requestedName = typeof message.outputPath === 'string'
            ? path.basename(message.outputPath)
            : 'python-review.md';
        const safeName = requestedName
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
            .replace(/[. ]+$/g, '') || 'python-review.md';
        const reportName = safeName.toLowerCase().endsWith('.md')
            ? safeName
            : `${safeName}.md`;
        const reportPath = path.join(reportDirectory, reportName);

        try {
            if (!fs.existsSync(executablePath)) {
                throw new Error(`诊断工具不存在: ${executablePath}`);
            }
            if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
                throw new Error(`目标目录不存在: ${targetPath}`);
            }
            await ensureMcdevDirectory(workspacePath);
            await fs.promises.mkdir(reportDirectory, { recursive: true });
        } catch (error) {
            sendStatus('error');
            vscode.window.showErrorMessage(`无法启动代码诊断：${String(error)}`);
            return;
        }

        const args = [
            targetPath,
            '--format',
            'markdown',
            '--output',
            reportPath,
        ];
        let stderr = '';
        let finished = false;

        try {
            const child = cp.spawn(executablePath, args, {
                cwd: workspacePath,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            this._reviewProcess = child;
            sendStatus('running');

            child.stderr.on('data', (chunk: Buffer) => {
                if (stderr.length < 32768) stderr += chunk.toString('utf8');
            });

            child.once('error', (error) => {
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;
                sendStatus('error');
                vscode.window.showErrorMessage(`代码诊断启动失败：${error.message}`);
            });

            child.once('close', (code) => {
                if (finished) return;
                finished = true;
                this._reviewProcess = undefined;

                if (code !== 0) {
                    sendStatus('error');
                    const detail = stderr.trim() || `退出码 ${code ?? 'unknown'}`;
                    vscode.window.showErrorMessage(`代码诊断失败：${detail}`);
                    return;
                }

                try {
                    const report = fs.readFileSync(reportPath, 'utf8');
                    const overview = report.match(
                        /^\|\s*\*\*\d+\*\*[^|]*\|\s*\*\*\d+\*\*[^|]*\|\s*\*\*(\d+)\*\*/m
                    );
                    if (!overview) {
                        throw new Error('无法从 Markdown 概览中解析诊断数量。');
                    }
                    const issueCount = Number.parseInt(overview[1], 10);
                    sendStatus(issueCount > 0 ? 'issues' : 'clean', {
                        issueCount,
                        outputPath: reportPath,
                    });
                } catch (error) {
                    sendStatus('error');
                    vscode.window.showErrorMessage(`诊断报告读取失败：${String(error)}`);
                }
            });
        } catch (error) {
            this._reviewProcess = undefined;
            sendStatus('error');
            vscode.window.showErrorMessage(`代码诊断启动失败：${String(error)}`);
        }
    }

    private async handleOpenReviewReport(reportPath: string | undefined): Promise<void> {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder || !reportPath || typeof reportPath !== 'string') {
            return;
        }

        const reportsRoot = path.resolve(workspaceFolder.uri.fsPath, '.mcdev', 'reviews');
        const resolvedReport = path.resolve(reportPath);
        if (
            resolvedReport !== reportsRoot &&
            !resolvedReport.startsWith(`${reportsRoot}${path.sep}`)
        ) {
            vscode.window.showErrorMessage('拒绝打开工作区诊断目录之外的文件。');
            return;
        }
        if (!fs.existsSync(resolvedReport) || path.extname(resolvedReport).toLowerCase() !== '.md') {
            vscode.window.showErrorMessage('诊断报告不存在。');
            return;
        }

        const document = await vscode.workspace.openTextDocument(resolvedReport);
        await vscode.window.showTextDocument(document, { preview: true });
    }

    private setupConfigSubscription(webview: vscode.Webview): void {
        this._configSubscription?.dispose();
        this._configSubscription = undefined;
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            return;
        }

        const currentWorkspacePath = normalizeWorkspacePath(workspaceFolder.uri.fsPath);
        this._configSubscription = this._configStore.onDidChange(async workspacePath => {
            if (normalizeWorkspacePath(workspacePath) !== currentWorkspacePath) {
                return;
            }
            const configRevision = ++this._configMessageRevision;
            try {
                const snapshot = await this._configStore.getSnapshot(workspaceFolder.uri.fsPath);
                this.cancelActivePreview();
                await this.postConfig(webview, workspaceFolder, snapshot, { configRevision });
                await this.postManagedState(webview);
            } catch (error) {
                console.error('Error refreshing shared .mcdev.json configuration:', error);
            }
        });
    }

    private async postConfig(
        webview: vscode.Webview,
        workspaceFolder: vscode.WorkspaceFolder,
        snapshot: McdevConfigSnapshot,
        options: {
            language?: string;
            needsInitialSave?: boolean;
            configRevision?: number;
        } = {}
    ): Promise<void> {
        const configRevision = options.configRevision ?? ++this._configMessageRevision;
        const skinPath = snapshot.config.skin_info?.skin;
        let skinPreviewUri: string | undefined;
        let skinPreviewErrorCode: string | undefined;
        if (typeof skinPath === 'string' && skinPath.trim()) {
            const filePath = path.isAbsolute(skinPath)
                ? skinPath
                : path.join(workspaceFolder.uri.fsPath, skinPath);
            const preview = await readSkinPreview(filePath);
            skinPreviewUri = preview.previewUri;
            skinPreviewErrorCode = preview.errorCode;
        }

        if (configRevision !== this._configMessageRevision) {
            return;
        }

        await webview.postMessage({
            type: 'init',
            content: JSON.stringify(snapshot.config),
            configRevision,
            language: options.language,
            needsInitialSave: options.needsInitialSave,
            skinPreviewUri,
            skinPreviewErrorCode,
            customSkins: this.getCustomSkins(workspaceFolder.uri.fsPath),
            gameExecutableDiscoverySupported: isGameExecutableDiscoverySupported
        });
    }

    /**
     * 获取 Webview HTML
     */
    public getHtmlForWebview(webview: vscode.Webview): string {
        const nonce = getNonce();
        const vscodeLanguage = vscode.env.language;
        const lang = (vscodeLanguage && vscodeLanguage.startsWith('zh')) ? 'zh' : 'en';

        // Get URIs for built webview assets
        const webviewPath = vscode.Uri.joinPath(this._extensionUri, 'out', 'webview');
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'sidebar.css'));
        const codiconsUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewPath, 'codicons', 'codicon.css'));

        return `<!doctype html>
<html lang="${lang}">
<head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>MC Dev Tools</title>
    <link href="${codiconsUri}" rel="stylesheet" />
    <link href="${styleUri}" rel="stylesheet" />
</head>
<body>
    <div id="root"></div>
    <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
</body>
</html>`;
    }
}

function normalizeWorkspacePath(workspacePath: string): string {
    const normalized = path.normalize(workspacePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function projectText(chinese: string, english: string): string {
    return vscode.env.language.toLowerCase().startsWith('zh') ? chinese : english;
}

function isVersionPart(value: unknown): value is VersionPart {
    return value === 'patch' || value === 'minor' || value === 'major';
}

function toProjectOperationError(error: unknown): ProjectOperationError {
    return error instanceof ProjectOperationError
        ? error
        : new ProjectOperationError(
            'project_operation_failed',
            error instanceof Error ? error.message : String(error),
            { cause: error }
        );
}

function assertDirectoryTarget(targetPath: string): void {
    try {
        if (fs.statSync(targetPath).isDirectory()) return;
    } catch (error) {
        throw new ProjectOperationError(
            'invalid_target',
            `The saved Mod target does not exist or is not a directory: ${targetPath}`,
            { path: targetPath, cause: error }
        );
    }
    throw new ProjectOperationError(
        'invalid_target',
        `The saved Mod target is not a directory: ${targetPath}`,
        { path: targetPath }
    );
}

function previewState(
    session: ProjectPreviewSession,
    target: ManagedModTarget | undefined
): NonNullable<ManagedModWebviewState['preview']> {
    const files = session.preview.files.map((file, index) => ({
        index,
        path: displayPreviewPath(file.path, target),
        viewed: session.viewedIndices.has(index)
    }));
    const viewedCount = files.filter(file => file.viewed).length;
    return {
        id: session.preview.id,
        operation: session.preview.operation,
        versionPart: session.preview.versionPart,
        files,
        viewedCount,
        unviewedCount: files.length - viewedCount
    };
}

function displayPreviewPath(filePath: string, target: ManagedModTarget | undefined): string {
    if (target && isContainedPath(target.targetRoot, filePath)) {
        return path.relative(target.targetRoot, filePath).split(path.sep).join('/');
    }
    if (target && isContainedPath(target.workspaceRoot, filePath)) {
        return `workspace/${path.relative(target.workspaceRoot, filePath).split(path.sep).join('/')}`;
    }
    return path.basename(filePath);
}
