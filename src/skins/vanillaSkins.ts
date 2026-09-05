import * as fs from 'fs';
import * as path from 'path';
import { unzipSync } from 'fflate';
import {
    SkinPreviewErrorCode,
    VanillaSkin,
    VanillaSkinsErrorCode
} from '../types';

export interface VanillaSkinsResult {
    readonly resolvedGameExecutablePath?: string;
    readonly skins: readonly VanillaSkin[];
    readonly errorCode?: VanillaSkinsErrorCode;
}

export interface SkinPreviewResult {
    readonly previewUri?: string;
    readonly errorCode?: SkinPreviewErrorCode;
}

interface SkinCatalogEntry {
    readonly localization_name?: unknown;
    readonly geometry?: unknown;
    readonly texture?: unknown;
    readonly type?: unknown;
}

export const MAX_SKIN_PREVIEW_BYTES = 8 * 1024 * 1024;
export const MAX_SKIN_CATALOG_BYTES = 1024 * 1024;
export const MAX_SKIN_CATALOG_ENTRIES = 256;
export const MAX_VANILLA_TEXTURE_READ_BYTES = 16 * 1024 * 1024;
export const MAX_NETEASE_4D_ARCHIVE_BYTES = 2 * 1024 * 1024;

export interface Netease4DSkinDescriptor {
    readonly id: string;
    readonly name: string;
    readonly directory: string;
    readonly archive: string;
    readonly previewEntry: string;
}

export const NETEASE_4D_SKINS: readonly Netease4DSkinDescriptor[] = [
    {
        id: 'netease4d:4680777111329095206',
        name: '4D测试皮肤',
        directory: 'v2025s5_ceshi',
        archive: '4680777111329095206.zip',
        previewEntry: 'v2025s5_ceshi/v2025s5_ceshi.png'
    },
    {
        id: 'netease4d:4674169033125275215',
        name: '黑洞之心',
        directory: 'v2024s4_cs_s2blackhole_skin',
        archive: '4674169033125275215.zip',
        previewEntry: 'v2024s4_cs_s2blackhole_skin/v2024s4_cs_s2blackhole_skin.png'
    },
    {
        id: 'netease4d:4682037015921590802',
        name: '4D云霄战姬',
        directory: 'xy_s6airplane_skin',
        archive: '4682037015921590802.zip',
        previewEntry: 'xy_s6airplane_skin/xy_s6airplane_skin.png'
    },
    {
        id: 'netease4d:4673037477981775941',
        name: '4D学生晴音',
        directory: 'xvniouxianga',
        archive: '4673037477981775941.zip',
        previewEntry: 'xvniouxianga/xvniouxianga.png'
    }
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHUNK_NAME = /^[A-Za-z]{4}$/;
const CATALOG_READ_BUDGET_EXCEEDED = 'catalog_read_budget_exceeded';
const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;
const CRC32_TABLE = Array.from({ length: 256 }, (_, value) => {
    let crc = value;
    for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    return crc >>> 0;
});

interface CatalogEntryReadResult {
    readonly bytesRead: number;
    readonly skin?: VanillaSkin;
}

type CatalogEntryResult =
    | CatalogEntryReadResult
    | typeof CATALOG_READ_BUDGET_EXCEEDED
    | undefined;

type BoundedFileReadResult =
    | { readonly status: 'ready'; readonly bytes: Buffer }
    | { readonly status: 'not_file' }
    | { readonly status: 'too_large'; readonly observedBytes: number };

/**
 * Resolves the requested executable when it is valid, otherwise the newest
 * discovered executable (the discovery API returns newest first).
 */
export async function resolveGameExecutablePath(
    requestedPath: unknown,
    discoveredPaths: readonly string[] = []
): Promise<string | undefined> {
    const requested = await validExecutablePath(requestedPath);
    if (requested) {
        return requested;
    }
    for (const discoveredPath of discoveredPaths) {
        const discovered = await validExecutablePath(discoveredPath);
        if (discovered) {
            return discovered;
        }
    }
    return undefined;
}

export async function loadVanillaSkins(
    gameExecutablePath: string
): Promise<VanillaSkinsResult> {
    const resolvedGameExecutablePath = await validExecutablePath(gameExecutablePath);
    if (!resolvedGameExecutablePath) {
        return failure('game_not_found');
    }

    const vanillaDirectory = path.join(
        path.dirname(resolvedGameExecutablePath),
        'data',
        'skin_packs',
        'vanilla'
    );
    const catalogPath = path.join(vanillaDirectory, 'skins.json');

    let catalogBytes: Buffer;
    try {
        const catalogRead = await readBoundedFile(catalogPath, MAX_SKIN_CATALOG_BYTES);
        if (catalogRead.status !== 'ready') {
            return failure('catalog_invalid', resolvedGameExecutablePath);
        }
        catalogBytes = catalogRead.bytes;
    } catch (error) {
        return failure(isMissingFileError(error) ? 'catalog_not_found' : 'catalog_invalid', resolvedGameExecutablePath);
    }

    let entries: SkinCatalogEntry[];
    try {
        const catalogText = catalogBytes.toString('utf8');
        const textWithoutBom = catalogText.charCodeAt(0) === 0xfeff
            ? catalogText.slice(1)
            : catalogText;
        const parsed: unknown = JSON.parse(textWithoutBom);
        if (
            !isObject(parsed)
            || !Array.isArray(parsed.skins)
            || parsed.skins.length > MAX_SKIN_CATALOG_ENTRIES
        ) {
            return failure('catalog_invalid', resolvedGameExecutablePath);
        }
        entries = parsed.skins as SkinCatalogEntry[];
    } catch {
        return failure('catalog_invalid', resolvedGameExecutablePath);
    }

    let realVanillaDirectory: string;
    try {
        realVanillaDirectory = await fs.promises.realpath(vanillaDirectory);
    } catch {
        return failure('catalog_invalid', resolvedGameExecutablePath);
    }

    const skins: VanillaSkin[] = [];
    const seenIds = new Set<string>();
    let remainingTextureReadBytes = MAX_VANILLA_TEXTURE_READ_BYTES;
    for (const entry of entries) {
        const loaded = await loadCatalogEntry(
            entry,
            vanillaDirectory,
            realVanillaDirectory,
            seenIds,
            remainingTextureReadBytes
        );
        if (loaded === CATALOG_READ_BUDGET_EXCEEDED) {
            return failure('catalog_invalid', resolvedGameExecutablePath);
        }
        if (!loaded) {
            continue;
        }
        remainingTextureReadBytes -= loaded.bytesRead;
        if (!loaded.skin) {
            continue;
        }
        skins.push(loaded.skin);
    }

    if (skins.length === 0) {
        return failure('no_skins', resolvedGameExecutablePath);
    }

    const netease4DSkins = await loadNetease4DSkins(resolvedGameExecutablePath);
    return {
        resolvedGameExecutablePath,
        skins: [...skins, ...netease4DSkins]
    };
}

export async function readSkinPreview(filePath: string): Promise<SkinPreviewResult> {
    const extension = path.extname(filePath).toLocaleLowerCase('en-US');
    if (extension === '.zip') {
        return readNetease4DPreview(filePath);
    }
    if (extension !== '.png') {
        return { errorCode: 'skin_not_png' };
    }

    try {
        const fileRead = await readBoundedFile(filePath, MAX_SKIN_PREVIEW_BYTES);
        if (fileRead.status === 'not_file') {
            return { errorCode: 'skin_not_found' };
        }
        if (fileRead.status === 'too_large') {
            return { errorCode: 'skin_too_large' };
        }
        if (!isPng(fileRead.bytes)) {
            return { errorCode: 'skin_not_png' };
        }
        return { previewUri: pngDataUri(fileRead.bytes) };
    } catch (error) {
        return {
            errorCode: isMissingFileError(error) ? 'skin_not_found' : 'skin_unreadable'
        };
    }
}

async function loadCatalogEntry(
    value: SkinCatalogEntry,
    vanillaDirectory: string,
    realVanillaDirectory: string,
    seenIds: Set<string>,
    remainingTextureReadBytes: number
): Promise<CatalogEntryResult> {
    if (
        !isObject(value)
        || value.type !== 'free'
        || typeof value.localization_name !== 'string'
        || value.localization_name.trim().length === 0
        || typeof value.texture !== 'string'
        || value.texture.trim().length === 0
        || (
            value.geometry !== 'geometry.humanoid.custom'
            && value.geometry !== 'geometry.humanoid.customSlim'
        )
    ) {
        return undefined;
    }

    let candidatePath: string;
    try {
        candidatePath = path.resolve(vanillaDirectory, value.texture);
    } catch {
        return undefined;
    }
    if (
        path.extname(candidatePath).toLocaleLowerCase('en-US') !== '.png'
        || !isContainedPath(vanillaDirectory, candidatePath)
    ) {
        return undefined;
    }

    const texture = path.relative(vanillaDirectory, candidatePath).split(path.sep).join('/');
    const comparisonId = texture.toLocaleLowerCase('en-US');
    if (seenIds.has(comparisonId)) {
        return undefined;
    }

    let realCandidatePath: string;
    try {
        realCandidatePath = await fs.promises.realpath(candidatePath);
    } catch {
        return undefined;
    }
    if (!isContainedPath(realVanillaDirectory, realCandidatePath)) {
        return undefined;
    }
    seenIds.add(comparisonId);

    const readLimit = Math.min(MAX_SKIN_PREVIEW_BYTES, remainingTextureReadBytes);
    let fileRead: BoundedFileReadResult;
    try {
        fileRead = await readBoundedFile(realCandidatePath, readLimit);
    } catch {
        return undefined;
    }
    if (fileRead.status === 'not_file') {
        return undefined;
    }
    if (fileRead.status === 'too_large') {
        if (fileRead.observedBytes > MAX_SKIN_PREVIEW_BYTES) {
            return undefined;
        }
        return CATALOG_READ_BUDGET_EXCEEDED;
    }
    if (!isPng(fileRead.bytes)) {
        return { bytesRead: fileRead.bytes.length };
    }

    return {
        bytesRead: fileRead.bytes.length,
        skin: {
            id: texture,
            name: value.localization_name,
            texture,
            path: candidatePath,
            slim: value.geometry === 'geometry.humanoid.customSlim',
            previewUri: pngDataUri(fileRead.bytes),
            kind: 'vanilla'
        }
    };
}

async function loadNetease4DSkins(
    gameExecutablePath: string
): Promise<VanillaSkin[]> {
    const supportDirectory = path.resolve(
        path.dirname(gameExecutablePath),
        '..',
        '..',
        '..',
        'componentcache',
        'support'
    );

    let realSupportDirectory: string;
    try {
        realSupportDirectory = await fs.promises.realpath(supportDirectory);
    } catch {
        return [];
    }

    const skins: VanillaSkin[] = [];
    for (const descriptor of NETEASE_4D_SKINS) {
        const archivePath = path.join(
            supportDirectory,
            descriptor.directory,
            descriptor.archive
        );
        if (!isContainedPath(supportDirectory, archivePath)) {
            continue;
        }

        let realArchivePath: string;
        try {
            realArchivePath = await fs.promises.realpath(archivePath);
        } catch {
            continue;
        }
        if (!isContainedPath(realSupportDirectory, realArchivePath)) {
            continue;
        }

        try {
            const archiveRead = await readBoundedFile(
                realArchivePath,
                MAX_NETEASE_4D_ARCHIVE_BYTES
            );
            if (archiveRead.status !== 'ready') {
                continue;
            }
            const preview = extractNetease4DPreview(archiveRead.bytes, descriptor);
            if (!preview) {
                continue;
            }
            skins.push({
                id: descriptor.id,
                name: descriptor.name,
                texture: `${descriptor.directory}/${descriptor.archive}`,
                path: archivePath,
                slim: false,
                previewUri: pngDataUri(preview),
                kind: 'netease4d'
            });
        } catch {
            continue;
        }
    }
    return skins;
}

async function readNetease4DPreview(filePath: string): Promise<SkinPreviewResult> {
    const descriptor = matchingNetease4DDescriptor(filePath);
    if (!descriptor) {
        return { errorCode: 'skin_not_png' };
    }

    try {
        const archiveRead = await readBoundedFile(
            filePath,
            MAX_NETEASE_4D_ARCHIVE_BYTES
        );
        if (archiveRead.status === 'not_file') {
            return { errorCode: 'skin_not_found' };
        }
        if (archiveRead.status === 'too_large') {
            return { errorCode: 'skin_too_large' };
        }
        const preview = extractNetease4DPreview(archiveRead.bytes, descriptor);
        return preview
            ? { previewUri: pngDataUri(preview) }
            : { errorCode: 'skin_unreadable' };
    } catch (error) {
        return {
            errorCode: isMissingFileError(error) ? 'skin_not_found' : 'skin_unreadable'
        };
    }
}

function matchingNetease4DDescriptor(
    filePath: string
): Netease4DSkinDescriptor | undefined {
    const archive = path.basename(filePath).toLocaleLowerCase('en-US');
    const directory = path.basename(path.dirname(filePath)).toLocaleLowerCase('en-US');
    return NETEASE_4D_SKINS.find(descriptor => (
        descriptor.archive.toLocaleLowerCase('en-US') === archive
        && descriptor.directory.toLocaleLowerCase('en-US') === directory
    ));
}

function extractNetease4DPreview(
    archiveBytes: Buffer,
    descriptor: Netease4DSkinDescriptor
): Buffer | undefined {
    const expectedEntry = normalizedZipEntry(descriptor.previewEntry);
    let matchingEntries = 0;
    let files: Record<string, Uint8Array>;
    try {
        files = unzipSync(archiveBytes, {
            filter: file => {
                if (normalizedZipEntry(file.name) !== expectedEntry) {
                    return false;
                }
                matchingEntries += 1;
                return matchingEntries === 1
                    && file.originalSize <= MAX_SKIN_PREVIEW_BYTES;
            }
        });
    } catch {
        return undefined;
    }
    if (matchingEntries !== 1) {
        return undefined;
    }

    const entry = Object.entries(files).find(([name]) => (
        normalizedZipEntry(name) === expectedEntry
    ));
    if (!entry) {
        return undefined;
    }
    const preview = Buffer.from(entry[1]);
    return preview.length <= MAX_SKIN_PREVIEW_BYTES && isPng(preview)
        ? preview
        : undefined;
}

function normalizedZipEntry(value: string): string {
    return value.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

async function readBoundedFile(
    filePath: string,
    maxBytes: number
): Promise<BoundedFileReadResult> {
    const handle = await fs.promises.open(filePath, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
            return { status: 'not_file' };
        }
        if (stat.size > maxBytes) {
            return { status: 'too_large', observedBytes: stat.size };
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        while (totalBytes <= maxBytes) {
            const readSize = Math.min(
                BOUNDED_READ_CHUNK_BYTES,
                maxBytes + 1 - totalBytes
            );
            const chunk = Buffer.allocUnsafe(readSize);
            const { bytesRead } = await handle.read(
                chunk,
                0,
                readSize,
                totalBytes
            );
            if (bytesRead === 0) {
                break;
            }
            totalBytes += bytesRead;
            if (totalBytes > maxBytes) {
                return { status: 'too_large', observedBytes: totalBytes };
            }
            chunks.push(bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead));
        }
        return {
            status: 'ready',
            bytes: Buffer.concat(chunks, totalBytes)
        };
    } finally {
        await handle.close();
    }
}

async function validExecutablePath(value: unknown): Promise<string | undefined> {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return undefined;
    }
    const resolved = path.resolve(value.trim());
    if (path.extname(resolved).toLocaleLowerCase('en-US') !== '.exe') {
        return undefined;
    }
    try {
        return (await fs.promises.stat(resolved)).isFile() ? resolved : undefined;
    } catch {
        return undefined;
    }
}

function isContainedPath(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative.length > 0
        && relative !== '..'
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative);
}

function pngDataUri(bytes: Buffer): string {
    return `data:image/png;base64,${bytes.toString('base64')}`;
}

function isPng(bytes: Buffer): boolean {
    if (bytes.length < 33 || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        return false;
    }

    let offset = PNG_SIGNATURE.length;
    let chunkIndex = 0;
    let sawIdat = false;
    while (offset < bytes.length) {
        if (bytes.length - offset < 12) {
            return false;
        }

        const dataLength = bytes.readUInt32BE(offset);
        const typeOffset = offset + 4;
        const dataOffset = typeOffset + 4;
        const crcOffset = dataOffset + dataLength;
        const nextOffset = crcOffset + 4;
        if (nextOffset > bytes.length) {
            return false;
        }

        const chunkType = bytes.toString('ascii', typeOffset, dataOffset);
        if (
            !PNG_CHUNK_NAME.test(chunkType)
            || crc32(bytes, typeOffset, crcOffset) !== bytes.readUInt32BE(crcOffset)
        ) {
            return false;
        }

        if (chunkIndex === 0) {
            if (
                chunkType !== 'IHDR'
                || dataLength !== 13
                || bytes.readUInt32BE(dataOffset) === 0
                || bytes.readUInt32BE(dataOffset + 4) === 0
                || !isValidPngColorFormat(
                    bytes[dataOffset + 8],
                    bytes[dataOffset + 9]
                )
                || bytes[dataOffset + 10] !== 0
                || bytes[dataOffset + 11] !== 0
                || bytes[dataOffset + 12] > 1
            ) {
                return false;
            }
        } else if (chunkType === 'IHDR') {
            return false;
        }

        if (chunkType === 'IDAT') {
            sawIdat = true;
        } else if (chunkType === 'IEND') {
            return dataLength === 0 && sawIdat && nextOffset === bytes.length;
        }

        offset = nextOffset;
        chunkIndex += 1;
    }
    return false;
}

function isValidPngColorFormat(bitDepth: number, colorType: number): boolean {
    switch (colorType) {
        case 0:
            return bitDepth === 1
                || bitDepth === 2
                || bitDepth === 4
                || bitDepth === 8
                || bitDepth === 16;
        case 2:
        case 4:
        case 6:
            return bitDepth === 8 || bitDepth === 16;
        case 3:
            return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
        default:
            return false;
    }
}

function crc32(bytes: Buffer, start: number, end: number): number {
    let crc = 0xffffffff;
    for (let index = start; index < end; index += 1) {
        crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function failure(
    errorCode: VanillaSkinsErrorCode,
    resolvedGameExecutablePath?: string
): VanillaSkinsResult {
    return { resolvedGameExecutablePath, skins: [], errorCode };
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
    if (!isObject(error) || typeof error.code !== 'string') {
        return false;
    }
    return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}
