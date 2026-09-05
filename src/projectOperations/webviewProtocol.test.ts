import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    MANAGED_MOD_MESSAGE_TYPES,
    parseManagedModWebviewMessage,
    planStalePreviewRegeneration,
    previewGenerationIsBlocked
} from './webviewProtocol';

test('routes every camelCase managed Mod Webview event', () => {
    const payloads: Record<string, Record<string, unknown>> = {
        manageMod: { index: 2 },
        leaveModManagement: {},
        refreshManagedMod: {},
        generateVersionPreview: { part: 'minor' },
        generateUuidPreview: {},
        openPreviewDiff: { previewId: 'preview', fileIndex: 1 },
        cancelPreview: { previewId: 'preview' },
        approvePreview: { previewId: 'preview' },
        projectConfigDirty: { dirty: true }
    };

    assert.deepEqual(Object.keys(payloads), [...MANAGED_MOD_MESSAGE_TYPES]);
    for (const [type, payload] of Object.entries(payloads)) {
        assert.equal(parseManagedModWebviewMessage({ type, ...payload })?.type, type);
    }
    assert.equal(parseManagedModWebviewMessage({ type: 'unrelatedMessage' }), undefined);
    for (const removedType of [
        'selectExportDirectory',
        'exportManagedMod',
        'projectExport',
        'resolveExportConflict'
    ]) {
        assert.equal(parseManagedModWebviewMessage({ type: removedType }), undefined);
    }
});

test('an active preview blocks replacement from forged or racing messages', () => {
    assert.equal(previewGenerationIsBlocked('preview-id', true), true);
    assert.equal(previewGenerationIsBlocked('preview-id', false), true);
    assert.equal(previewGenerationIsBlocked(undefined, true), true);
    assert.equal(previewGenerationIsBlocked(undefined, false), false);
});

test('preview_stale recovery only plans regeneration and requires a new approval', () => {
    const plan = planStalePreviewRegeneration({
        operation: 'bump-version',
        versionPart: 'major'
    });
    assert.deepEqual(plan, {
        operation: 'bump-version',
        versionPart: 'major',
        requiresFreshApproval: true
    });
    assert.equal('apply' in plan, false);
    assert.equal('approved' in plan, false);
});
