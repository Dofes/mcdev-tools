import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    MCDK_PREVIEW_SCHEME,
    previewDocumentContent,
    previewDocumentUriParts
} from './previewDocuments';
import { ProjectPreviewSession } from './previewStore';

test('builds separate before/after read-only URIs without any disk path', () => {
    const session = previewSession();
    const before = previewDocumentUriParts(session, 0, 'before');
    const after = previewDocumentUriParts(session, 0, 'after');

    assert.equal(before.scheme, MCDK_PREVIEW_SCHEME);
    assert.equal(after.scheme, MCDK_PREVIEW_SCHEME);
    assert.notEqual(before.path, after.path);
    assert.match(before.path, /\/before\.json$/);
    assert.match(after.path, /\/after\.json$/);
    for (const uri of [before, after]) {
        assert.equal(uri.scheme === 'file', false);
        assert.equal(uri.path.includes('private'), false);
        assert.equal(uri.path.includes('manifest'), false);
        assert.equal(uri.path.includes('D:'), false);
    }
});

test('serves immutable before and after snapshot contents by URI side', () => {
    const session = previewSession();
    const lookup = {
        getPreviewFileByDocumentToken(token: string, index: number) {
            return token === session.documentToken && index === 0
                ? session.preview.files[0]
                : undefined;
        }
    };

    assert.equal(
        previewDocumentContent(previewDocumentUriParts(session, 0, 'before'), lookup),
        'original snapshot'
    );
    assert.equal(
        previewDocumentContent(previewDocumentUriParts(session, 0, 'after'), lookup),
        'proposed snapshot'
    );
});

function previewSession(): ProjectPreviewSession {
    const file = {
        path: 'D:/private/mod/BP/manifest.json',
        before: 'original snapshot',
        after: 'proposed snapshot'
    };
    const protocolValue = {
        id: 'cli-secret-id',
        operation: 'bump-version',
        root: 'C:/workspace',
        target: 'D:/private/mod',
        version_part: 'patch',
        files: [file],
        opaque_approval: 'approval-secret'
    };
    return {
        documentToken: '0123456789abcdef0123456789abcdef',
        viewedIndices: new Set(),
        preview: {
            id: 'cli-secret-id',
            operation: 'bump-version',
            root: 'C:/workspace',
            target: 'D:/private/mod',
            versionPart: 'patch',
            files: [file],
            opaqueApproval: 'approval-secret',
            protocolValue
        },
        result: {
            operation: 'bump-version',
            modifiedFiles: [],
            warnings: [],
            preview: {
                id: 'cli-secret-id',
                operation: 'bump-version',
                root: 'C:/workspace',
                target: 'D:/private/mod',
                versionPart: 'patch',
                files: [file],
                opaqueApproval: 'approval-secret',
                protocolValue
            }
        }
    };
}
