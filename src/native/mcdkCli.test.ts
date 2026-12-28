import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import test from 'node:test';
import { repairMacExecutables, resolveMcdkPath } from './mcdkCli';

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
