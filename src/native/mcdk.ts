import * as vscode from 'vscode';
import { resolveMcdkPath } from './mcdkCli';

/**
 * 获取当前工作区使用的 mcdk 路径，launch.json 中的配置优先于插件设置
 */
export function getMcdkPath(extensionPath: string, launchMcdkPath?: string): string {
    const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? extensionPath;
    const mcdkPathConfig = launchMcdkPath
        ?? vscode.workspace.getConfiguration('mcdev-tools').get<string>('mcdkPath', '');
    return resolveMcdkPath(workspacePath, mcdkPathConfig, extensionPath);
}
