import * as vscode from 'vscode';
import { installGame, listGameVersions, resolveMcdkPath } from './mcdkCli';

const GAME_DOWNLOAD_URL = 'https://mcdev.webapp.163.com/#/square';

/**
 * 获取当前工作区使用的 mcdk 路径，launch.json 中的配置优先于插件设置
 */
export function getMcdkPath(extensionPath: string, launchMcdkPath?: string): string {
    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? extensionPath;
    const mcdkPathConfig = launchMcdkPath
        ?? vscode.workspace.getConfiguration('mcdev-tools').get<string>('mcdkPath', '');
    return resolveMcdkPath(workspacePath, mcdkPathConfig, extensionPath);
}

/**
 * macOS 启动游戏前检查：还没有导入过游戏时引导导入，返回 false 表示不继续启动
 */
export async function ensureGameImported(mcdkPath: string): Promise<boolean> {
    if (process.platform !== 'darwin') {
        return true;
    }
    // 查询失败时照常启动，由 mcdk 在终端中说明原因
    const versions = await listGameVersions(mcdkPath).catch(() => undefined);
    if (versions?.length !== 0) {
        return true;
    }

    const choice = await vscode.window.showInformationMessage(
        '在 Mac 上运行游戏，需要先导入一次网易官方的手机版测试工具 APK。',
        { modal: true },
        '选择 APK…', '打开下载页面'
    );
    if (choice === '打开下载页面') {
        await vscode.env.openExternal(vscode.Uri.parse(GAME_DOWNLOAD_URL));
    }
    return choice === '选择 APK…' && await importGame(mcdkPath) !== undefined;
}

/**
 * 选择 APK 并导入，返回导入的版本；取消或失败时返回 undefined
 */
export async function importGame(mcdkPath: string): Promise<string | undefined> {
    const result = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        openLabel: '导入',
        title: '选择手机版测试工具 APK',
        filters: {
            'APK': ['apk']
        }
    });
    if (!result || result.length === 0) {
        return undefined;
    }

    try {
        return await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: '导入手机版测试工具'
        }, progress => installGame(mcdkPath, result[0].fsPath, message => progress.report({ message })));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`导入手机版测试工具失败: ${message}`);
        return undefined;
    }
}
