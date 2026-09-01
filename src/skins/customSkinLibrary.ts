import * as path from 'path';
import { CustomSkin } from '../types';

export const MAX_CUSTOM_SKINS = 64;
const MAX_CUSTOM_SKIN_PATH_LENGTH = 32_768;

export function customSkinLibraryStorageKey(workspacePath: string): string {
    const normalized = path.normalize(workspacePath);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    return `customSkinLibrary:${key}`;
}

export function parseCustomSkinLibrary(value: unknown): CustomSkin[] {
    if (!Array.isArray(value)) {
        return [];
    }

    const skins: CustomSkin[] = [];
    const seenPaths = new Set<string>();
    for (const candidate of value) {
        if (skins.length >= MAX_CUSTOM_SKINS) {
            break;
        }
        if (!isRecord(candidate)) {
            continue;
        }
        if (typeof candidate.path !== 'string' || typeof candidate.slim !== 'boolean') {
            continue;
        }

        const skinPath = candidate.path.trim();
        if (!skinPath || skinPath.length > MAX_CUSTOM_SKIN_PATH_LENGTH) {
            continue;
        }
        const comparisonPath = comparablePath(skinPath);
        if (seenPaths.has(comparisonPath)) {
            continue;
        }
        seenPaths.add(comparisonPath);
        skins.push({ path: skinPath, slim: candidate.slim });
    }
    return skins;
}

function comparablePath(value: string): string {
    const normalized = path.normalize(value).replace(/\\/g, '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
