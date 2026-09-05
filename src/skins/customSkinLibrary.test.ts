import * as assert from 'node:assert/strict';
import * as path from 'path';
import { test } from 'node:test';
import {
    customSkinLibraryStorageKey,
    MAX_CUSTOM_SKINS,
    parseCustomSkinLibrary
} from './customSkinLibrary';

test('parses, trims, and deduplicates custom skin entries', () => {
    assert.deepEqual(parseCustomSkinLibrary([
        { path: '  skins/first.png  ', slim: false },
        { path: 'skins/./first.png', slim: true },
        null,
        { path: 'skins/second.png', slim: true },
        { path: '', slim: false },
        { path: 'skins/missing-model.png' }
    ]), [
        { path: 'skins/first.png', slim: false },
        { path: 'skins/second.png', slim: true }
    ]);
});

test('rejects invalid state and caps the custom skin library', () => {
    assert.deepEqual(parseCustomSkinLibrary({}), []);
    const entries = Array.from({ length: MAX_CUSTOM_SKINS + 5 }, (_, index) => ({
        path: `skin-${index}.png`,
        slim: index % 2 === 0
    }));
    const parsed = parseCustomSkinLibrary(entries);
    assert.equal(parsed.length, MAX_CUSTOM_SKINS);
    assert.deepEqual(parsed.at(-1), {
        path: `skin-${MAX_CUSTOM_SKINS - 1}.png`,
        slim: (MAX_CUSTOM_SKINS - 1) % 2 === 0
    });
});

test('builds a stable workspace-specific storage key', () => {
    const workspace = path.join('D:', 'Projects', 'Example');
    const expectedPath = process.platform === 'win32'
        ? path.normalize(workspace).toLowerCase()
        : path.normalize(workspace);
    assert.equal(
        customSkinLibraryStorageKey(workspace),
        `customSkinLibrary:${expectedPath}`
    );
});
