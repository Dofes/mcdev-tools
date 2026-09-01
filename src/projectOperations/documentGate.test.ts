import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import {
    dirtyProjectDocumentPaths,
    dirtyWorkspaceDocumentPaths,
    isContainedPath
} from './documentGate';

test('finds every dirty file document in the first workspace root', () => {
    const root = path.resolve('test-data', 'work', 'addon');
    const expected = [
        path.join(root, '.mcdev.json'),
        path.join(root, 'BP', 'manifest.json'),
        path.join(root, 'scripts', 'main.py')
    ].sort((left, right) => left.localeCompare(right));
    assert.deepEqual(dirtyWorkspaceDocumentPaths(root, [
        { scheme: 'file', fsPath: path.join(root, 'BP', 'manifest.json'), isDirty: true },
        { scheme: 'file', fsPath: path.join(root, 'scripts', 'main.py'), isDirty: true },
        { scheme: 'file', fsPath: path.join(root, '.mcdev.json'), isDirty: true },
        { scheme: 'file', fsPath: path.join(root, 'RP', 'manifest.json'), isDirty: false }
    ]), expected);
});

test('ignores other workspace roots, sibling paths, untitled documents, and clean files', () => {
    const root = path.resolve('test-data', 'work', 'addon');
    assert.deepEqual(dirtyWorkspaceDocumentPaths(root, [
        { scheme: 'file', fsPath: path.join(`${root}-other`, 'manifest.json'), isDirty: true },
        { scheme: 'file', fsPath: path.resolve('test-data', 'second-root', 'manifest.json'), isDirty: true },
        { scheme: 'untitled', fsPath: path.join(root, 'new.py'), isDirty: true },
        { scheme: 'file', fsPath: path.join(root, 'manifest.json'), isDirty: false }
    ]), []);
});

test('path containment does not accept the workspace directory itself or a prefix sibling', () => {
    const root = path.resolve('test-data', 'work', 'addon');
    assert.equal(isContainedPath(root, root), false);
    assert.equal(isContainedPath(root, path.join(root, 'manifest.json')), true);
    assert.equal(isContainedPath(root, path.join(`${root}-old`, 'manifest.json')), false);
});

test('also gates dirty documents in a selected external Mod target', () => {
    const workspace = path.resolve('test-data', 'work', 'addon');
    const external = path.resolve('test-data', 'external', 'selected-mod');
    const externalFile = path.join(external, 'scripts', 'main.py');
    assert.deepEqual(dirtyProjectDocumentPaths(workspace, external, [
        { scheme: 'file', fsPath: externalFile, isDirty: true },
        {
            scheme: 'file',
            fsPath: path.resolve('test-data', 'external', 'other-mod', 'main.py'),
            isDirty: true
        }
    ]), [externalFile]);
});
