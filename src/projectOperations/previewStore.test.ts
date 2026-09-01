import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectPreviewStore } from './previewStore';
import { ProjectOperationResult } from './types';

test('keeps at most three in-memory preview sessions and evicts the oldest', () => {
    const store = new ProjectPreviewStore(3);
    const first = store.add(result('one'));
    store.add(result('two'));
    store.add(result('three'));
    const fourth = store.add(result('four'));

    assert.equal(store.size, 3);
    assert.equal(store.get('one'), undefined);
    assert.ok(store.get('two'));
    assert.ok(store.get('four'));
    assert.equal(store.getFileByDocumentToken(first.documentToken, 0), undefined);
    assert.equal(store.getFileByDocumentToken(fourth.documentToken, 0)?.after, 'after-four');
});

test('uses opaque random document tokens and tracks viewed files per session', () => {
    const store = new ProjectPreviewStore();
    const session = store.add(result('preview-secret-path'));

    assert.match(session.documentToken, /^[0-9a-f]{32}$/);
    assert.equal(session.documentToken.includes('secret'), false);
    assert.equal(store.markViewed('preview-secret-path', 0), true);
    assert.equal(store.markViewed('preview-secret-path', 0), false);
    assert.deepEqual([...store.get('preview-secret-path')!.viewedIndices], [0]);
});

function result(id: string): ProjectOperationResult {
    const protocolValue = {
        id,
        operation: 'bump-version',
        root: 'C:/workspace',
        target: 'D:/private/target',
        version_part: 'patch',
        files: [{ path: `D:/private/target/${id}.json`, before: `before-${id}`, after: `after-${id}` }],
        opaque_approval: `approval-${id}`
    };
    return {
        operation: 'bump-version',
        modifiedFiles: [],
        warnings: [],
        preview: {
            id,
            operation: 'bump-version',
            root: 'C:/workspace',
            target: 'D:/private/target',
            versionPart: 'patch',
            files: [{ path: `D:/private/target/${id}.json`, before: `before-${id}`, after: `after-${id}` }],
            opaqueApproval: `approval-${id}`,
            protocolValue
        }
    };
}
