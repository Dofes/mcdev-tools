import * as path from 'path';
import { ProjectPreviewSession } from './previewStore';
import { ProjectPreviewFile } from './types';

export const MCDK_PREVIEW_SCHEME = 'mcdk-preview';
export type PreviewDocumentSide = 'before' | 'after';

export interface PreviewDocumentUriLike {
    readonly scheme: string;
    readonly path: string;
}

export interface PreviewDocumentLookup {
    getPreviewFileByDocumentToken(token: string, fileIndex: number): ProjectPreviewFile | undefined;
}

export function previewDocumentUriParts(
    session: ProjectPreviewSession,
    fileIndex: number,
    side: PreviewDocumentSide
): PreviewDocumentUriLike {
    const file = session.preview.files[fileIndex];
    if (!file) {
        throw new Error(`Preview file ${fileIndex} does not exist`);
    }
    const extension = safeExtension(file.path);
    return {
        scheme: MCDK_PREVIEW_SCHEME,
        // Random token + ordinal + side + extension: never a disk directory or filename.
        path: `/${session.documentToken}/${fileIndex}/${side}${extension}`
    };
}

export function previewDocumentContent(
    uri: PreviewDocumentUriLike,
    lookup: PreviewDocumentLookup
): string | undefined {
    const reference = parsePreviewDocumentUri(uri);
    if (!reference) return undefined;
    const file = lookup.getPreviewFileByDocumentToken(reference.token, reference.fileIndex);
    return reference.side === 'before' ? file?.before : file?.after;
}

export function parsePreviewDocumentUri(
    uri: PreviewDocumentUriLike
): { token: string; fileIndex: number; side: PreviewDocumentSide } | undefined {
    if (uri.scheme !== MCDK_PREVIEW_SCHEME) return undefined;
    const match = /^\/([0-9a-f]{32})\/(\d+)\/(before|after)(?:\.[a-z0-9]+)?$/i.exec(uri.path);
    if (!match) return undefined;
    const fileIndex = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(fileIndex)) return undefined;
    return {
        token: match[1],
        fileIndex,
        side: match[3].toLowerCase() as PreviewDocumentSide
    };
}

function safeExtension(filePath: string): string {
    const extension = path.extname(filePath).toLowerCase();
    return /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : '.preview';
}
