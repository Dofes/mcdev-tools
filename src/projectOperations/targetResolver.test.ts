import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { resolveManagedModTarget } from './targetResolver';
import { ProjectOperationError } from './types';

test('resolves the selected saved included_mod_dirs index relative to the workspace', () => {
    const workspace = path.resolve('test-data', 'workspace');
    const target = resolveManagedModTarget(workspace, [
        'Mods/First',
        { path: 'Mods/Second', hot_reload: false }
    ], 1);

    assert.equal(target.index, 1);
    assert.equal(target.configuredPath, 'Mods/Second');
    assert.equal(target.targetRoot, path.resolve(workspace, 'Mods/Second'));
    assert.equal(target.external, false);
    assert.equal(target.label, 'Second');
});

test('allows a saved external target but never accepts an invalid index or entry', () => {
    const workspace = path.resolve('test-data', 'workspace');
    const external = path.resolve('test-data', 'external-mod');
    assert.equal(resolveManagedModTarget(workspace, [external], 0).external, true);

    for (const [entries, index] of [
        [undefined, 0],
        [[], 0],
        [[{ path: null }], 0],
        [[{ path: 42 }], 0],
        [[{ path: '   ' }], 0],
        [['   '], 0],
        [['valid'], 1]
    ] as const) {
        assert.throws(
            () => resolveManagedModTarget(workspace, entries, index),
            (error: unknown) => error instanceof ProjectOperationError && error.code === 'invalid_target'
        );
    }
});

test('defaults an object with no path, or an explicit empty path, to the workspace root', () => {
    const workspace = path.resolve('test-data', 'workspace');
    for (const entry of [
        { hot_reload: true },
        { path: '', enabled: true }
    ]) {
        const target = resolveManagedModTarget(workspace, [entry], 0);
        assert.equal(target.configuredPath, './');
        assert.equal(target.targetRoot, workspace);
        assert.equal(target.external, false);
        assert.equal(target.label, path.basename(workspace));
    }
});
