import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, TestContext } from 'node:test';
import { commitChanges } from './fileTransaction';
import { ProjectOperationError, ProjectPreviewFile } from './types';

async function files(t: TestContext): Promise<{ directory: string; changes: ProjectPreviewFile[] }> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mcdev-plugin-transaction-'));
    const changes = [0, 1].map(index => ({
        path: path.join(directory, index + '.json'), before: 'original-' + index, after: 'approved-' + index
    }));
    for (const file of changes) await fs.writeFile(file.path, file.before);
    t.after(async () => {
        assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(directory).startsWith('mcdev-plugin-transaction-'));
        await fs.rm(directory, { recursive: true, force: true });
    });
    return { directory, changes };
}
const text = (file: string) => fs.readFile(file, 'utf8');
const code = (value: string) => (error: unknown) => error instanceof ProjectOperationError && error.code === value;
async function noRecoveryFiles(directory: string) {
    assert.deepEqual((await fs.readdir(directory)).sort(), ['0.json', '1.json']);
}

test('successful commit writes all reviewed contents and removes temporary files and backups', async t => {
    const { directory, changes } = await files(t);
    assert.deepEqual(await commitChanges(changes), []);
    for (const file of changes) assert.equal(await text(file.path), file.after);
    await noRecoveryFiles(directory);
});

test('stale input is rejected before any original is replaced', async t => {
    const { directory, changes } = await files(t);
    await fs.writeFile(changes[1].path, 'newer external content');
    await assert.rejects(commitChanges(changes), code('preview_stale'));
    assert.equal(await text(changes[0].path), changes[0].before);
    assert.equal(await text(changes[1].path), 'newer external content');
    await noRecoveryFiles(directory);
});

test('later replacement failure rolls back every earlier file', async t => {
    const { directory, changes } = await files(t);
    await assert.rejects(commitChanges(changes, {
        link: async (source, destination) => {
            if (String(source).endsWith('.tmp') && destination === changes[1].path) throw new Error('Injected replacement failure');
            await fs.link(source, destination);
        }
    }), code('io_error'));
    for (const file of changes) assert.equal(await text(file.path), file.before);
    await noRecoveryFiles(directory);
});

test('configuration or document changes during staging prevent any write and clean up', async t => {
    const { directory, changes } = await files(t);
    let calls = 0;
    await assert.rejects(commitChanges(changes, {
        assertCanWrite: () => { if (++calls === 2) throw new ProjectOperationError('documents_dirty', 'An editor became dirty'); }
    }), code('documents_dirty'));
    for (const file of changes) assert.equal(await text(file.path), file.before);
    await noRecoveryFiles(directory);
});

test('cancellation after the first replacement rolls it back', async t => {
    const { directory, changes } = await files(t);
    let installed = false;
    await assert.rejects(commitChanges(changes, {
        link: async (source, destination) => {
            await fs.link(source, destination);
            if (String(source).endsWith('.tmp') && destination === changes[0].path) installed = true;
        },
        assertCanWrite: () => { if (installed) throw new ProjectOperationError('invalid_preview', 'Cancelled'); }
    }), code('invalid_preview'));
    for (const file of changes) assert.equal(await text(file.path), file.before);
    await noRecoveryFiles(directory);
});

test('a source saved while it is claimed is restored with the newer external bytes', async t => {
    const { directory, changes } = await files(t);
    await assert.rejects(commitChanges(changes, {
        rename: async (source, destination) => {
            if (source === changes[1].path && String(destination).endsWith('.bak')) {
                await fs.writeFile(changes[1].path, 'external save during claim');
            }
            await fs.rename(source, destination);
        }
    }), code('preview_stale'));
    assert.equal(await text(changes[0].path), changes[0].before);
    assert.equal(await text(changes[1].path), 'external save during claim');
    await noRecoveryFiles(directory);
});

test('failed rollback preserves the backup and an externally edited replacement', async t => {
    const { directory, changes } = await files(t);
    let message = '';
    await assert.rejects(commitChanges(changes, {
        rename: async (source, destination) => {
            if (source === changes[1].path && String(destination).endsWith('.bak')) {
                await fs.writeFile(changes[0].path, 'external edit after install');
                throw new Error('Injected later failure');
            }
            await fs.rename(source, destination);
        }
    }), error => {
        assert.ok(error instanceof ProjectOperationError);
        assert.equal(error.code, 'rollback_failed');
        message = error.message;
        return true;
    });
    assert.equal(await text(changes[0].path), 'external edit after install');
    assert.equal(await text(changes[1].path), changes[1].before);
    const backups = (await fs.readdir(directory)).filter(name => name.endsWith('.bak'));
    assert.equal(backups.length, 1);
    const backup = path.join(directory, backups[0]);
    assert.equal(await text(backup), changes[0].before);
    assert.ok(message.includes(backup));
});

test('a backup that cannot be restored remains available for manual recovery', async t => {
    const { directory, changes } = await files(t);
    await assert.rejects(commitChanges(changes, {
        link: async (source, destination) => {
            if ((String(source).endsWith('.tmp') && destination === changes[1].path)
                || (String(source).endsWith('.bak') && destination === changes[0].path)) throw new Error('Injected I/O failure');
            await fs.link(source, destination);
        }
    }), code('rollback_failed'));
    assert.equal(await text(changes[1].path), changes[1].before);
    const backups = (await fs.readdir(directory)).filter(name => name.endsWith('.bak'));
    assert.equal(backups.length, 1);
    assert.equal(await text(path.join(directory, backups[0])), changes[0].before);
});

test('hard-linked inputs are rejected without changing either link', async t => {
    const { directory, changes } = await files(t);
    const alias = path.join(directory, 'alias.json');
    await fs.link(changes[0].path, alias);
    await assert.rejects(commitChanges(changes), code('preview_stale'));
    assert.equal(await text(alias), changes[0].before);
    assert.equal(await text(changes[0].path), changes[0].before);
});


test('a path recreated immediately before installation is never overwritten', async t => {
    const { directory, changes } = await files(t);
    await assert.rejects(commitChanges(changes, {
        link: async (source, destination) => {
            if (String(source).endsWith('.tmp') && destination === changes[0].path) {
                await fs.writeFile(destination, 'new external file', { flag: 'wx' });
            }
            await fs.link(source, destination);
        }
    }), code('rollback_failed'));
    assert.equal(await text(changes[0].path), 'new external file');
    assert.equal(await text(changes[1].path), changes[1].before);
    const backup = (await fs.readdir(directory)).find(name => name.endsWith('.bak'))!;
    assert.equal(await text(path.join(directory, backup)), changes[0].before);
});

test('filesystems without exclusive installation support fail before changing originals', async t => {
    const { directory, changes } = await files(t);
    await assert.rejects(commitChanges(changes, {
        link: async () => { throw new Error('Hard links unavailable'); }
    }), code('io_error'));
    for (const file of changes) assert.equal(await text(file.path), file.before);
    await noRecoveryFiles(directory);
});
