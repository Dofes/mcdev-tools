import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { zipSync } from 'fflate';
import { after, test } from 'node:test';
import {
    loadVanillaSkins,
    MAX_NETEASE_4D_ARCHIVE_BYTES,
    MAX_SKIN_CATALOG_BYTES,
    MAX_SKIN_CATALOG_ENTRIES,
    MAX_SKIN_PREVIEW_BYTES,
    MAX_VANILLA_TEXTURE_READ_BYTES,
    NETEASE_4D_SKINS,
    Netease4DSkinDescriptor,
    readSkinPreview,
    resolveGameExecutablePath
} from './vanillaSkins';

const temporaryRoots: string[] = [];
const validPngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
);
const validPngDataUri = `data:image/png;base64,${validPngBytes.toString('base64')}`;

after(async () => {
    for (const root of temporaryRoots) {
        await fs.promises.rm(root, { recursive: true, force: true });
    }
});

test('loads only free PNG skins and recognizes the customSlim geometry', async () => {
    const fixture = await createFixture();
    await writeTexture(fixture, 'classic/Steve.PNG', validPngBytes);
    await writeTexture(fixture, 'Alex.png', validPngBytes);
    await writeTexture(fixture, 'Dummy.png', validPngBytes);
    await writeTexture(fixture, 'Locked.png', validPngBytes);
    await writeCatalog(fixture, {
        skins: [
            skin('Steve', 'classic/Steve.PNG', 'geometry.humanoid.custom', 'free'),
            skin('Alex', 'Alex.png', 'geometry.humanoid.customSlim', 'free'),
            skin('Dummy', 'Dummy.png', 'geometry.humanoid.custom', 'custom'),
            skin('Locked', 'Locked.png', 'geometry.humanoid.custom', 'paid')
        ]
    });

    const result = await loadVanillaSkins(fixture.executablePath);

    assert.equal(result.errorCode, undefined);
    assert.equal(result.resolvedGameExecutablePath, path.resolve(fixture.executablePath));
    assert.deepEqual(result.skins.map(value => ({
        id: value.id,
        name: value.name,
        texture: value.texture,
        slim: value.slim,
        previewUri: value.previewUri,
        kind: value.kind
    })), [
        {
            id: 'classic/Steve.PNG',
            name: 'Steve',
            texture: 'classic/Steve.PNG',
            slim: false,
            previewUri: validPngDataUri,
            kind: 'vanilla'
        },
        {
            id: 'Alex.png',
            name: 'Alex',
            texture: 'Alex.png',
            slim: true,
            previewUri: validPngDataUri,
            kind: 'vanilla'
        }
    ]);
});

test('loads the four official NetEase 4D skin archives with fixed previews', async () => {
    const fixture = await createFixture();
    await writeTexture(fixture, 'Steve.png', validPngBytes);
    await writeCatalog(fixture, {
        skins: [skin('Steve', 'Steve.png', 'geometry.humanoid.custom', 'free')]
    });
    for (const descriptor of NETEASE_4D_SKINS) {
        await writeNetease4DArchive(fixture, descriptor, validPngBytes);
    }

    const result = await loadVanillaSkins(fixture.executablePath);
    const fourDSkins = result.skins.filter(value => value.kind === 'netease4d');

    assert.equal(result.errorCode, undefined);
    assert.deepEqual(fourDSkins.map(value => ({
        id: value.id,
        name: value.name,
        texture: value.texture,
        path: value.path,
        slim: value.slim,
        previewUri: value.previewUri
    })), NETEASE_4D_SKINS.map(descriptor => ({
        id: descriptor.id,
        name: descriptor.name,
        texture: `${descriptor.directory}/${descriptor.archive}`,
        path: path.join(fixture.supportDirectory, descriptor.directory, descriptor.archive),
        slim: false,
        previewUri: validPngDataUri
    })));
});

test('skips missing, corrupt, unexpected, and oversized NetEase 4D archives', async () => {
    const fixture = await createFixture();
    await writeTexture(fixture, 'Steve.png', validPngBytes);
    await writeCatalog(fixture, {
        skins: [skin('Steve', 'Steve.png', 'geometry.humanoid.custom', 'free')]
    });

    await writeNetease4DArchive(fixture, NETEASE_4D_SKINS[0], validPngBytes);
    const corruptPath = archivePath(fixture, NETEASE_4D_SKINS[1]);
    await fs.promises.mkdir(path.dirname(corruptPath), { recursive: true });
    await fs.promises.writeFile(corruptPath, 'not a zip');
    const unexpectedPath = archivePath(fixture, NETEASE_4D_SKINS[2]);
    await fs.promises.mkdir(path.dirname(unexpectedPath), { recursive: true });
    await fs.promises.writeFile(unexpectedPath, zipSync({
        [`../${NETEASE_4D_SKINS[2].previewEntry}`]: validPngBytes
    }));
    const oversizedPath = await writeNetease4DArchive(
        fixture,
        NETEASE_4D_SKINS[3],
        validPngBytes
    );
    await fs.promises.truncate(oversizedPath, MAX_NETEASE_4D_ARCHIVE_BYTES + 1);

    const result = await loadVanillaSkins(fixture.executablePath);

    assert.equal(result.errorCode, undefined);
    assert.deepEqual(
        result.skins.filter(value => value.kind === 'netease4d').map(value => value.id),
        [NETEASE_4D_SKINS[0].id]
    );
    assert.deepEqual(result.skins.filter(value => value.kind === 'vanilla').map(value => value.id), [
        'Steve.png'
    ]);
});

test('rejects traversal, non-PNG, invalid, oversized, and missing texture files', async () => {
    const fixture = await createFixture();
    await writeTexture(fixture, 'Steve.png', validPngBytes);
    await writeTexture(fixture, 'Broken.png', Buffer.from('not a png'));
    await writeTexture(fixture, 'Huge.png', validPngBytes);
    await writeTexture(fixture, 'UnknownGeometry.png', validPngBytes);
    await fs.promises.truncate(
        path.join(fixture.vanillaDirectory, 'Huge.png'),
        MAX_SKIN_PREVIEW_BYTES + 1
    );
    await fs.promises.writeFile(path.join(fixture.vanillaDirectory, '..', 'escaped.png'), 'escaped');
    await fs.promises.writeFile(path.join(fixture.vanillaDirectory, 'notes.jpg'), 'jpg');
    await writeCatalog(fixture, {
        skins: [
            skin('Escaped', '../escaped.png', 'geometry.humanoid.custom', 'free'),
            skin('Missing', 'missing.png', 'geometry.humanoid.custom', 'free'),
            skin('Not PNG', 'notes.jpg', 'geometry.humanoid.custom', 'free'),
            skin('Broken', 'Broken.png', 'geometry.humanoid.custom', 'free'),
            skin('Huge', 'Huge.png', 'geometry.humanoid.custom', 'free'),
            skin('Unknown Geometry', 'UnknownGeometry.png', 'geometry.unknown', 'free'),
            skin('Steve', 'Steve.png', 'geometry.humanoid.custom', 'free')
        ]
    });

    const result = await loadVanillaSkins(fixture.executablePath);

    assert.equal(result.errorCode, undefined);
    assert.deepEqual(result.skins.map(value => value.id), ['Steve.png']);
});

test('returns catalog_not_found when skins.json is missing', async () => {
    const fixture = await createFixture();
    const result = await loadVanillaSkins(fixture.executablePath);
    assert.equal(result.errorCode, 'catalog_not_found');
    assert.deepEqual(result.skins, []);
});

test('returns catalog_invalid for malformed JSON or an invalid catalog shape', async () => {
    const malformedFixture = await createFixture();
    await fs.promises.writeFile(malformedFixture.catalogPath, '{not json', 'utf8');
    assert.equal(
        (await loadVanillaSkins(malformedFixture.executablePath)).errorCode,
        'catalog_invalid'
    );

    const invalidShapeFixture = await createFixture();
    await writeCatalog(invalidShapeFixture, { skins: {} });
    assert.equal(
        (await loadVanillaSkins(invalidShapeFixture.executablePath)).errorCode,
        'catalog_invalid'
    );
});

test('rejects oversized catalogs, excessive entries, and cumulative texture reads', async () => {
    const oversizedCatalogFixture = await createFixture();
    await fs.promises.writeFile(oversizedCatalogFixture.catalogPath, '{}', 'utf8');
    await fs.promises.truncate(
        oversizedCatalogFixture.catalogPath,
        MAX_SKIN_CATALOG_BYTES + 1
    );
    assert.equal(
        (await loadVanillaSkins(oversizedCatalogFixture.executablePath)).errorCode,
        'catalog_invalid'
    );

    const excessiveEntriesFixture = await createFixture();
    await writeCatalog(excessiveEntriesFixture, {
        skins: Array.from({ length: MAX_SKIN_CATALOG_ENTRIES + 1 }, (_, index) => (
            skin(`Skin ${index}`, `skin-${index}.png`, 'geometry.humanoid.custom', 'free')
        ))
    });
    assert.equal(
        (await loadVanillaSkins(excessiveEntriesFixture.executablePath)).errorCode,
        'catalog_invalid'
    );

    const textureBudgetFixture = await createFixture();
    const textureBytes = pngWithTextPayload(Math.floor(MAX_VANILLA_TEXTURE_READ_BYTES / 3));
    await writeTexture(textureBudgetFixture, 'one.png', textureBytes);
    await writeTexture(textureBudgetFixture, 'two.png', textureBytes);
    await writeTexture(textureBudgetFixture, 'three.png', textureBytes);
    await writeTexture(textureBudgetFixture, 'four.png', textureBytes);
    await writeCatalog(textureBudgetFixture, {
        skins: ['one', 'two', 'three', 'four'].map(name => (
            skin(name, `${name}.png`, 'geometry.humanoid.custom', 'free')
        ))
    });
    assert.equal(
        (await loadVanillaSkins(textureBudgetFixture.executablePath)).errorCode,
        'catalog_invalid'
    );
});

test('skips an oversized texture when the remaining catalog budget is smaller', async () => {
    const fixture = await createFixture();
    const textureBytes = pngWithTextPayload(Math.floor(MAX_VANILLA_TEXTURE_READ_BYTES / 3));
    await writeTexture(fixture, 'one.png', textureBytes);
    await writeTexture(fixture, 'two.png', textureBytes);
    await writeTexture(fixture, 'Huge.png', validPngBytes);
    await fs.promises.truncate(
        path.join(fixture.vanillaDirectory, 'Huge.png'),
        MAX_SKIN_PREVIEW_BYTES + 1
    );
    await writeCatalog(fixture, {
        skins: [
            skin('one', 'one.png', 'geometry.humanoid.custom', 'free'),
            skin('two', 'two.png', 'geometry.humanoid.custom', 'free'),
            skin('Huge', 'Huge.png', 'geometry.humanoid.custom', 'free')
        ]
    });

    const result = await loadVanillaSkins(fixture.executablePath);

    assert.equal(result.errorCode, undefined);
    assert.deepEqual(result.skins.map(value => value.id), ['one.png', 'two.png']);
});

test('returns no_skins when every catalog entry is filtered out', async () => {
    const fixture = await createFixture();
    await writeCatalog(fixture, {
        skins: [skin('Missing', 'missing.png', 'geometry.humanoid.custom', 'free')]
    });

    const result = await loadVanillaSkins(fixture.executablePath);
    assert.equal(result.errorCode, 'no_skins');
    assert.deepEqual(result.skins, []);
});

test('prefers a valid requested executable and otherwise uses the first valid discovery', async () => {
    const requested = await createFixture();
    const newest = await createFixture();
    const older = await createFixture();

    assert.equal(
        await resolveGameExecutablePath(requested.executablePath, [newest.executablePath]),
        path.resolve(requested.executablePath)
    );
    assert.equal(
        await resolveGameExecutablePath(path.join(requested.root, 'missing.exe'), [
            newest.executablePath,
            older.executablePath
        ]),
        path.resolve(newest.executablePath)
    );
    assert.equal(
        await resolveGameExecutablePath(undefined, [
            path.join(newest.root, 'stale.exe'),
            older.executablePath
        ]),
        path.resolve(older.executablePath)
    );
    assert.equal(await resolveGameExecutablePath(undefined, []), undefined);
});

test('builds custom PNG previews and reports invalid or missing paths', async () => {
    const fixture = await createFixture();
    const pngPath = path.join(fixture.root, 'custom.PNG');
    const invalidPngPath = path.join(fixture.root, 'invalid.png');
    const invalidColorTypePath = path.join(fixture.root, 'invalid-color-type.png');
    const truncatedPngPath = path.join(fixture.root, 'truncated.png');
    const corruptPngPath = path.join(fixture.root, 'corrupt.png');
    const oversizedPngPath = path.join(fixture.root, 'oversized.png');
    const textPath = path.join(fixture.root, 'custom.txt');
    await fs.promises.writeFile(pngPath, validPngBytes);
    await fs.promises.writeFile(invalidPngPath, 'custom');
    const invalidColorTypeBytes = Buffer.from(validPngBytes);
    invalidColorTypeBytes[25] = 1;
    invalidColorTypeBytes.writeUInt32BE(
        testCrc32(invalidColorTypeBytes, 12, 29),
        29
    );
    await fs.promises.writeFile(invalidColorTypePath, invalidColorTypeBytes);
    await fs.promises.writeFile(truncatedPngPath, validPngBytes.subarray(0, 33));
    const corruptPngBytes = Buffer.from(validPngBytes);
    corruptPngBytes[corruptPngBytes.length - 1] ^= 0xff;
    await fs.promises.writeFile(corruptPngPath, corruptPngBytes);
    await fs.promises.writeFile(oversizedPngPath, validPngBytes);
    await fs.promises.truncate(oversizedPngPath, MAX_SKIN_PREVIEW_BYTES + 1);
    await fs.promises.writeFile(textPath, 'custom');

    assert.deepEqual(await readSkinPreview(pngPath), {
        previewUri: validPngDataUri
    });
    assert.deepEqual(await readSkinPreview(invalidPngPath), { errorCode: 'skin_not_png' });
    assert.deepEqual(await readSkinPreview(invalidColorTypePath), { errorCode: 'skin_not_png' });
    assert.deepEqual(await readSkinPreview(truncatedPngPath), { errorCode: 'skin_not_png' });
    assert.deepEqual(await readSkinPreview(corruptPngPath), { errorCode: 'skin_not_png' });
    assert.deepEqual(await readSkinPreview(oversizedPngPath), { errorCode: 'skin_too_large' });
    assert.deepEqual(await readSkinPreview(textPath), { errorCode: 'skin_not_png' });
    assert.deepEqual(
        await readSkinPreview(path.join(fixture.root, 'missing.png')),
        { errorCode: 'skin_not_found' }
    );
});

test('builds previews for known NetEase 4D archives and rejects other ZIP files', async () => {
    const fixture = await createFixture();
    const archive = await writeNetease4DArchive(
        fixture,
        NETEASE_4D_SKINS[0],
        validPngBytes
    );
    const unknownArchive = path.join(fixture.root, 'unknown.zip');
    await fs.promises.writeFile(unknownArchive, zipSync({
        'preview.png': validPngBytes
    }));

    assert.deepEqual(await readSkinPreview(archive), {
        previewUri: validPngDataUri
    });
    assert.deepEqual(await readSkinPreview(unknownArchive), {
        errorCode: 'skin_not_png'
    });
    assert.deepEqual(
        await readSkinPreview(archivePath(fixture, NETEASE_4D_SKINS[1])),
        { errorCode: 'skin_not_found' }
    );
});

interface Fixture {
    readonly root: string;
    readonly executablePath: string;
    readonly vanillaDirectory: string;
    readonly catalogPath: string;
    readonly supportDirectory: string;
}

async function createFixture(): Promise<Fixture> {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcdev-skins-'));
    temporaryRoots.push(root);
    const versionDirectory = path.join(
        root,
        'game',
        'MinecraftPE_Netease',
        '3.9.0.0'
    );
    const executablePath = path.join(versionDirectory, 'Minecraft.Windows.exe');
    const vanillaDirectory = path.join(versionDirectory, 'data', 'skin_packs', 'vanilla');
    const supportDirectory = path.join(root, 'componentcache', 'support');
    await fs.promises.mkdir(vanillaDirectory, { recursive: true });
    await fs.promises.writeFile(executablePath, '');
    return {
        root,
        executablePath,
        vanillaDirectory,
        catalogPath: path.join(vanillaDirectory, 'skins.json'),
        supportDirectory
    };
}

async function writeCatalog(fixture: Fixture, catalog: unknown): Promise<void> {
    await fs.promises.writeFile(fixture.catalogPath, JSON.stringify(catalog), 'utf8');
}

async function writeTexture(fixture: Fixture, relativePath: string, bytes: Buffer): Promise<void> {
    const texturePath = path.join(fixture.vanillaDirectory, ...relativePath.split('/'));
    await fs.promises.mkdir(path.dirname(texturePath), { recursive: true });
    await fs.promises.writeFile(texturePath, bytes);
}

async function writeNetease4DArchive(
    fixture: Fixture,
    descriptor: Netease4DSkinDescriptor,
    previewBytes: Buffer
): Promise<string> {
    const targetPath = archivePath(fixture, descriptor);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.promises.writeFile(targetPath, zipSync({
        [descriptor.previewEntry]: previewBytes
    }));
    return targetPath;
}

function archivePath(
    fixture: Fixture,
    descriptor: Netease4DSkinDescriptor
): string {
    return path.join(fixture.supportDirectory, descriptor.directory, descriptor.archive);
}

function skin(name: string, texture: string, geometry: string, type: string): object {
    return {
        localization_name: name,
        texture,
        geometry,
        type
    };
}

function pngWithTextPayload(payloadLength: number): Buffer {
    const iendOffset = validPngBytes.length - 12;
    const chunk = Buffer.alloc(payloadLength + 12, 0x61);
    chunk.writeUInt32BE(payloadLength, 0);
    chunk.write('tEXt', 4, 'ascii');
    chunk[8] = 0x6b;
    chunk[9] = 0;
    chunk.writeUInt32BE(testCrc32(chunk, 4, payloadLength + 8), payloadLength + 8);
    return Buffer.concat([
        validPngBytes.subarray(0, iendOffset),
        chunk,
        validPngBytes.subarray(iendOffset)
    ]);
}

function testCrc32(bytes: Buffer, start: number, end: number): number {
    let crc = 0xffffffff;
    for (let index = start; index < end; index += 1) {
        crc ^= bytes[index];
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}
