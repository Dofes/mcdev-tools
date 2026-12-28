import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import test from 'node:test';
import {
    installGame, isEditorGameRunning, listGameVersions, repairMacExecutables, resolveMcdkPath
} from './mcdkCli';

const workspace = path.resolve('workspace');
const extension = path.resolve('extension');
const windowsMcdk = path.join(extension, 'bin', 'native', 'windows', 'x64', 'mcdk.exe');
const macDirectory = path.join(extension, 'bin', 'native', 'macos', 'arm64');

test('mcdk path falls back to the bundled one of the platform', () => {
    assert.equal(resolveMcdkPath(workspace, '', extension, 'win32'), windowsMcdk);
    assert.equal(resolveMcdkPath(workspace, '', extension, 'darwin'), path.join(macDirectory, 'mcdk'));
});

test('mcdk path prefers the setting and resolves it against the workspace', () => {
    for (const platform of ['win32', 'darwin'] as const) {
        assert.equal(resolveMcdkPath(workspace, 'tools/mcdk', extension, platform), path.join(workspace, 'tools', 'mcdk'));
        assert.equal(resolveMcdkPath(workspace, '/opt/mcdk', extension, platform), '/opt/mcdk');
    }
    assert.equal(
        resolveMcdkPath(workspace, 'tools/mcdk.exe', extension, 'win32'),
        path.join(workspace, 'tools', 'mcdk.exe')
    );
});

test('mcdk path ignores Windows settings on macOS', () => {
    for (const configured of ['D:\\tools\\mcdk.exe', 'd:/tools/mcdk', 'tools\\mcdk', './tools/mcdk.exe']) {
        assert.equal(resolveMcdkPath(workspace, configured, extension, 'darwin'), path.join(macDirectory, 'mcdk'));
    }
});

test('macOS executables get their permission back', { skip: process.platform === 'win32' }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcdev-executables-'));
    const files = ['mcdk', 'McdkRuntime.app/Contents/MacOS/McdkRuntime']
        .map(file => path.join(root, 'bin', 'native', 'macos', 'arm64', file));
    for (const file of files) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, '', { mode: 0o644 });
    }
    await repairMacExecutables(root);
    for (const file of files) {
        assert.equal((await fs.stat(file)).mode & 0o777, 0o755);
    }
});

/**
 * 用 node 顶替 mcdk：`node games …` 会执行当前目录下的 games.js
 */
async function withFakeMcdk(
    script: string,
    run: (mcdkPath: string) => Promise<void>,
    command = 'games'
): Promise<void> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mcdev-mcdk-'));
    await fs.writeFile(path.join(directory, `${command}.js`), script);
    const previous = process.cwd();
    process.chdir(directory);
    try {
        await run(process.execPath);
    } finally {
        process.chdir(previous);
    }
}

test('imported game versions keep the order of mcdk', async () => {
    const games = [{ version: '3.11.0.1', latest: true }, { version: '3.10.100.301421', latest: false }];
    await withFakeMcdk(`console.log(${JSON.stringify(JSON.stringify({ configured: null, games }))})`, async mcdk => {
        assert.deepEqual(await listGameVersions(mcdk), ['3.11.0.1', '3.10.100.301421']);
    });
});

test('no imported game is an empty list although mcdk exits with an error', async () => {
    const script = 'console.log(\'{"games":[]}\'); console.error("[ERROR] 没有游戏"); process.exitCode = 3;';
    await withFakeMcdk(script, async mcdk => {
        assert.deepEqual(await listGameVersions(mcdk), []);
    });
});

test('a missing mcdk is reported instead of an empty list', async () => {
    await assert.rejects(listGameVersions(path.join(workspace, 'mcdk')), /ENOENT/);
});

test('importing a game reports progress line by line and returns the version', async () => {
    const script = [
        'console.error("正在读取");',
        'console.error("正在导入 " + process.argv.slice(2).join(" "));',
        'console.log(JSON.stringify({ version: "3.10.100.301421", imported: true }));'
    ].join('\n');
    await withFakeMcdk(script, async mcdk => {
        const progress: string[] = [];
        assert.equal(await installGame(mcdk, 'a b.apk', message => progress.push(message)), '3.10.100.301421');
        assert.deepEqual(progress, ['正在读取', '正在导入 install a b.apk']);
    });
});

test('a failed import carries the reason from mcdk', async () => {
    const script = 'console.error("正在读取\\n[ERROR] 这不是手机版测试工具的 APK"); process.exitCode = 3;';
    await withFakeMcdk(script, async mcdk => {
        await assert.rejects(installGame(mcdk, 'x.apk', () => undefined), { message: '这不是手机版测试工具的 APK' });
    });
});

test('only games started by an editor count as running', async () => {
    const sessions = [{ name: 'a', launch: { background: true } }, { name: 'default', launch: { startedBy: 'editor' } }];
    for (const [listed, running] of [[sessions, true], [sessions.slice(0, 1), false], [[], false]] as const) {
        await withFakeMcdk(`console.log(${JSON.stringify(JSON.stringify(listed))})`, async mcdk => {
            assert.equal(await isEditorGameRunning(mcdk, workspace), running);
        }, 'ps');
    }
});
