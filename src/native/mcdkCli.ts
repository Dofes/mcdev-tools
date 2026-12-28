import { promises as fs } from 'fs';
import * as path from 'path';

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
