import { randomBytes } from 'crypto';
import {
    ProjectMutationPreview,
    ProjectOperationError,
    ProjectOperationResult,
    ProjectPreviewFile
} from './types';

export const MAX_PREVIEW_SESSIONS = 3;

interface StoredPreviewSession {
    readonly result: ProjectOperationResult;
    readonly preview: ProjectMutationPreview;
    readonly documentToken: string;
    readonly viewed: Set<number>;
}

export interface ProjectPreviewSession {
    readonly result: ProjectOperationResult;
    readonly preview: ProjectMutationPreview;
    readonly documentToken: string;
    readonly viewedIndices: ReadonlySet<number>;
}

/** In-memory only: approval material and preview contents must never be persisted. */
export class ProjectPreviewStore {
    private readonly sessions = new Map<string, StoredPreviewSession>();
    private readonly tokenToId = new Map<string, string>();

    constructor(private readonly maximumSessions = MAX_PREVIEW_SESSIONS) {
        if (!Number.isInteger(maximumSessions) || maximumSessions < 1) {
            throw new Error('maximumSessions must be a positive integer');
        }
    }

    public get size(): number {
        return this.sessions.size;
    }

    public add(result: ProjectOperationResult): ProjectPreviewSession {
        const preview = result.preview;
        if (!preview) {
            throw new ProjectOperationError('invalid_preview', 'mcdk did not return a mutation preview');
        }

        this.remove(preview.id);
        while (this.sessions.size >= this.maximumSessions) {
            const oldestId = this.sessions.keys().next().value as string | undefined;
            if (!oldestId) break;
            this.remove(oldestId);
        }

        let documentToken: string;
        do {
            documentToken = randomBytes(16).toString('hex');
        } while (this.tokenToId.has(documentToken));
        const stored: StoredPreviewSession = {
            result,
            preview,
            documentToken,
            viewed: new Set<number>()
        };
        this.sessions.set(preview.id, stored);
        this.tokenToId.set(documentToken, preview.id);
        return snapshot(stored);
    }

    public get(previewId: string): ProjectPreviewSession | undefined {
        const stored = this.sessions.get(previewId);
        return stored ? snapshot(stored) : undefined;
    }

    public getFileByDocumentToken(
        documentToken: string,
        fileIndex: number
    ): ProjectPreviewFile | undefined {
        const previewId = this.tokenToId.get(documentToken);
        if (!previewId || !Number.isInteger(fileIndex) || fileIndex < 0) {
            return undefined;
        }
        return this.sessions.get(previewId)?.preview.files[fileIndex];
    }

    public markViewed(previewId: string, fileIndex: number): boolean {
        const stored = this.sessions.get(previewId);
        if (!stored || !Number.isInteger(fileIndex) || !stored.preview.files[fileIndex]) {
            return false;
        }
        const previousSize = stored.viewed.size;
        stored.viewed.add(fileIndex);
        return stored.viewed.size !== previousSize;
    }

    public remove(previewId: string): boolean {
        const stored = this.sessions.get(previewId);
        if (!stored) {
            return false;
        }
        this.sessions.delete(previewId);
        this.tokenToId.delete(stored.documentToken);
        stored.viewed.clear();
        return true;
    }

    public clear(): void {
        for (const previewId of [...this.sessions.keys()]) {
            this.remove(previewId);
        }
    }
}

function snapshot(stored: StoredPreviewSession): ProjectPreviewSession {
    return {
        result: stored.result,
        preview: stored.preview,
        documentToken: stored.documentToken,
        viewedIndices: new Set(stored.viewed)
    };
}
