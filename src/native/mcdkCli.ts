import * as cp from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as readline from 'readline';

const MACOS_DIRECTORY = path.join('bin', 'native', 'macos', 'arm64');
const MACOS_EXECUTABLES = [
    'mcdk',
    'mcdk_stdio_bridge',
    'McdkRuntime.app/Contents/MacOS/McdkRuntime'
];

/**
 * 解析 mcdk 路径：优先使用配置（相对路径基于工作区），否则使用插件内置
 */
export function resolveMcdkPath(
    workspacePath: string,
    mcdkPathConfig: string,
    extensionPath: string,
    platform: NodeJS.Platform = process.platform
): string {
    const isMac = platform === 'darwin';
    // 工作区设置可能与 Windows 共用，macOS 上忽略其中的 Windows 路径
    if (mcdkPathConfig && !(isMac && /^[a-z]:|\\|\.exe$/i.test(mcdkPathConfig))) {
        return path.isAbsolute(mcdkPathConfig)
            ? mcdkPathConfig
            : path.join(workspacePath, mcdkPathConfig);
    }
    return isMac
        ? path.join(extensionPath, MACOS_DIRECTORY, 'mcdk')
        : path.join(extensionPath, 'bin', 'native', 'windows', 'x64', 'mcdk.exe');
}

/**
 * 补上 macOS 内置程序的可执行权限，在 Windows 上打包的 VSIX 不保留该权限
 */
export async function repairMacExecutables(extensionPath: string): Promise<void> {
    await Promise.all(MACOS_EXECUTABLES.map(file =>
        fs.chmod(path.join(extensionPath, MACOS_DIRECTORY, file), 0o755).catch(() => undefined)
    ));
}

/**
 * 获取 macOS 上已导入的游戏版本，新版本在前
 */
export async function listGameVersions(mcdkPath: string): Promise<string[]> {
    const { games } = await runMcdkCommand<{ games: Array<{ version: string }> }>(mcdkPath, ['games']);
    return games.map(game => game.version);
}

/**
 * 从 APK 导入游戏并返回其版本
 */
export async function installGame(
    mcdkPath: string,
    apkPath: string,
    onProgress: (message: string) => void
): Promise<string> {
    const { version } = await runMcdkCommand<{ version: string }>(
        mcdkPath,
        ['games', 'install', apkPath],
        onProgress
    );
    return version;
}

/**
 * 工程里有没有从编辑器启动的游戏正在运行
 */
export async function isEditorGameRunning(mcdkPath: string, workspacePath: string): Promise<boolean> {
    const sessions = await runMcdkCommand<Array<{ launch?: { startedBy?: string } }>>(
        mcdkPath,
        ['ps', '--project', workspacePath]
    );
    return sessions.some(session => session.launch?.startedBy === 'editor');
}

function runMcdkCommand<T>(
    mcdkPath: string,
    args: string[],
    onProgress: (message: string) => void = () => undefined
): Promise<T> {
    return new Promise((resolve, reject) => {
        const child = cp.execFile(mcdkPath, args, (error, stdout, stderr) => {
            try {
                // 不看退出码：没有游戏时 mcdk games 返回 3，但仍输出空列表
                resolve(JSON.parse(stdout) as T);
            } catch {
                const reason = /^\[ERROR\] (.+)$/m.exec(stderr)?.[1];
                reject(new Error(reason ?? error?.message ?? `解析 mcdk 输出失败: ${stdout}`));
            }
        });
        readline.createInterface({ input: child.stderr! }).on('line', onProgress);
    });
}
