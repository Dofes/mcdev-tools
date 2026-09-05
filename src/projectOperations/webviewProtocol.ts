import { MutationOperation, VersionPart } from './types';

export const MANAGED_MOD_MESSAGE_TYPES = [
    'manageMod',
    'leaveModManagement',
    'refreshManagedMod',
    'generateVersionPreview',
    'generateUuidPreview',
    'openPreviewDiff',
    'cancelPreview',
    'approvePreview',
    'projectConfigDirty'
] as const;

export type ManagedModWebviewMessage =
    | { readonly type: 'manageMod'; readonly index: unknown }
    | { readonly type: 'leaveModManagement' }
    | { readonly type: 'refreshManagedMod' }
    | { readonly type: 'generateVersionPreview'; readonly part: unknown; readonly dirty: boolean }
    | { readonly type: 'generateUuidPreview'; readonly dirty: boolean }
    | { readonly type: 'openPreviewDiff'; readonly previewId: unknown; readonly fileIndex: unknown }
    | { readonly type: 'cancelPreview'; readonly previewId: unknown }
    | { readonly type: 'approvePreview'; readonly previewId: unknown }
    | { readonly type: 'projectConfigDirty'; readonly dirty: unknown };

/** Keeps snake_case CLI details out of the Webview and centralizes legacy aliases. */
export function parseManagedModWebviewMessage(value: unknown): ManagedModWebviewMessage | undefined {
    if (!isRecord(value) || typeof value.type !== 'string') return undefined;
    switch (value.type) {
        case 'manageMod':
            return { type: 'manageMod', index: value.index };
        case 'leaveModManagement':
            return { type: 'leaveModManagement' };
        case 'refreshManagedMod':
        case 'projectRefresh':
            return { type: 'refreshManagedMod' };
        case 'generateVersionPreview':
        case 'projectBumpVersion':
            return { type: 'generateVersionPreview', part: value.part, dirty: value.dirty === true };
        case 'generateUuidPreview':
        case 'projectRegenerateUuids':
            return { type: 'generateUuidPreview', dirty: value.dirty === true };
        case 'openPreviewDiff':
            return { type: 'openPreviewDiff', previewId: value.previewId, fileIndex: value.fileIndex };
        case 'cancelPreview':
            return { type: 'cancelPreview', previewId: value.previewId };
        case 'approvePreview':
            return { type: 'approvePreview', previewId: value.previewId };
        case 'projectConfigDirty':
            return { type: 'projectConfigDirty', dirty: value.dirty };
        default:
            return undefined;
    }
}

export interface StalePreviewRegenerationPlan {
    readonly operation: MutationOperation;
    readonly versionPart?: VersionPart;
    readonly requiresFreshApproval: true;
}

/** Host-side defense; the UI's disabled state is not a trust boundary. */
export function previewGenerationIsBlocked(
    activePreviewId: string | undefined,
    hasAnyPreviewSession: boolean
): boolean {
    return activePreviewId !== undefined || hasAnyPreviewSession;
}

/** A stale approval can only become a new preview, never an automatic second apply. */
export function planStalePreviewRegeneration(preview: {
    readonly operation: MutationOperation;
    readonly versionPart?: VersionPart;
}): StalePreviewRegenerationPlan {
    return {
        operation: preview.operation,
        versionPart: preview.operation === 'bump-version' ? preview.versionPart ?? 'patch' : undefined,
        requiresFreshApproval: true
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
