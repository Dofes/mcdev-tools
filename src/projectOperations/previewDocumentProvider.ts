import * as vscode from 'vscode';
import { ProjectPreviewSession } from './previewStore';
import { ProjectOperationsService } from './service';
import {
    MCDK_PREVIEW_SCHEME,
    PreviewDocumentSide,
    previewDocumentContent,
    previewDocumentUriParts
} from './previewDocuments';

export { MCDK_PREVIEW_SCHEME } from './previewDocuments';

/** Read-only virtual documents backed only by the bounded in-memory preview store. */
export class McdevPreviewDocumentProvider implements vscode.TextDocumentContentProvider {
    constructor(private readonly service: ProjectOperationsService) {}

    public provideTextDocumentContent(uri: vscode.Uri): string {
        const content = previewDocumentContent(uri, this.service);
        if (content === undefined) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return content;
    }

    public uriFor(
        session: ProjectPreviewSession,
        fileIndex: number,
        side: PreviewDocumentSide
    ): vscode.Uri {
        try {
            return vscode.Uri.from(previewDocumentUriParts(session, fileIndex, side));
        } catch {
            throw vscode.FileSystemError.FileNotFound(`Preview file ${fileIndex}`);
        }
    }
}
