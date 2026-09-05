import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, TestContext } from 'node:test';
import { parse } from 'jsonc-parser';
import { ProjectOperationsService } from './service';
import { ProjectPreviewSession } from './previewStore';
import { ProjectOperationError, VersionPart } from './types';
import { TextDocumentState } from './documentGate';

const uuid = (id: number) => id.toString(16).padStart(8, '0') + '-1111-4111-8111-111111111111';
const worldFiles = ['world_behavior_packs.json', 'world_resource_packs.json', 'netease_world_behavior_packs.json', 'netease_world_resource_packs.json'];

async function fixture(t: TestContext) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'mcdev-plugin-project-'));
    const root = path.join(temporary, 'workspace');
    await fs.mkdir(root);
    let documents: TextDocumentState[] = [];
    const service = new ProjectOperationsService({ documents: () => documents });
    t.after(async () => {
        service.dispose();
        assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(temporary).startsWith('mcdev-plugin-project-'));
        await fs.rm(temporary, { recursive: true, force: true });
    });
    return { root, temporary, service, setDocuments: (value: TextDocumentState[]) => { documents = value; } };
}

function pack(id: number, type = 'data', dependencies: unknown[] = []) {
    return {
        format_version: 2,
        header: { name: '测试包 ' + id, uuid: uuid(id), version: [1, 2, 3] },
        modules: [{ type, uuid: uuid(id + 1000), version: [1, 2, 3] }],
        dependencies,
        metadata: { authors: ['Author'], custom: 'Keep me' }
    };
}

async function write(file: string, value: unknown): Promise<string> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
    return file;
}
const contents = (file: string) => fs.readFile(file, 'utf8');
const data = async (file: string) => parse((await contents(file)).replace(/^\uFEFF/, ''));
const code = (expected: string) => (error: unknown) => error instanceof ProjectOperationError && error.code === expected;
function reviewed(service: ProjectOperationsService, session: ProjectPreviewSession): void {
    session.preview.files.forEach((_file, index) => service.markPreviewViewed(session.preview.id, index));
}

for (const [part, expected] of [['major', [2, 0, 0]], ['minor', [1, 3, 0]], ['patch', [1, 2, 4]]] as const) {
    test(part + ' increments only version fields, preserving JSONC, BOM, CRLF and other bytes', async t => {
        const { root, service } = await fixture(t);
        const file = path.join(root, 'manifest.json');
        const source = '\uFEFF' + JSON.stringify(pack(1), null, '\t')
            .replace('"format_version": 2,', '"format_version": 2, // keep this comment')
            .replace('"custom": "Keep me"', '"custom": "\\u4E2D Keep me"')
            .replace(/\n/g, '\r\n') + '\r\n';
        await write(file, source);
        const session = await service.previewBumpVersion(root, part as VersionPart, root);
        assert.equal(await contents(file), source, 'Preview must not write anything');
        assert.equal(session.viewedIndices.size, 0);
        reviewed(service, session);
        const result = await service.applyPreview(root, session.preview.id);
        assert.deepEqual(result.modifiedFiles, [file]);
        const output = await contents(file);
        assert.equal(output, session.preview.files[0].after, 'Apply must use the reviewed bytes');
        assert.equal(output.charCodeAt(0), 0xfeff);
        assert.ok(output.includes('// keep this comment\r\n'));
        assert.ok(output.includes('"custom": "\\u4E2D Keep me"'));
        assert.ok(!output.replace(/\r\n/g, '').includes('\n'));
        assert.deepEqual((await data(file)).header.version, expected);
        assert.deepEqual((await data(file)).modules[0].version, expected);
        assert.equal((await data(file)).header.uuid, uuid(1));
        await assert.rejects(service.applyPreview(root, session.preview.id), code('invalid_preview'));
    });
}

test('runs project operations without an executable or a child process', async t => {
    const { root, service } = await fixture(t);
    const nativeProcess = require('node:child_process');
    for (const method of ['spawn', 'spawnSync', 'exec', 'execFile'] as const) {
        t.mock.method(nativeProcess, method, () => { throw new Error('Project operations must not start a process'); });
    }
    await write(path.join(root, 'manifest.json'), pack(1, 'script'));
    const inspection = await service.inspect(root);
    assert.equal(inspection.project?.kind, 'pack');
    assert.equal(inspection.project?.behaviorPackCount, 1);
    const session = await service.previewBumpVersion(root, 'patch', root);
    reviewed(service, session);
    await service.applyPreview(root, session.preview.id);
});

test('external target updates workspace references and all four world lists, leaving sibling pack identity alone', async t => {
    const { root, temporary, service } = await fixture(t);
    const target = path.join(temporary, '外部 Mod');
    const targetFile = await write(path.join(target, 'manifest.json'), pack(1));
    const consumerFile = await write(path.join(root, 'consumer', 'manifest.json'), pack(2, 'resources', [
        { uuid: uuid(1), version: [1, 2, 3] }, { module_name: '@minecraft/server', version: '1.9.0' }
    ]));
    const beforeConsumer = await data(consumerFile);
    await write(path.join(root, '.mcdev.json'), { included_mod_dirs: ['../外部 Mod', './consumer'] });
    for (const name of worldFiles) await write(path.join(root, name), [{ pack_id: uuid(1), version: [1, 2, 3] }]);
    const inspection = await service.inspect(root, target);
    assert.equal(inspection.project?.kind, 'pack');
    assert.equal(inspection.project?.behaviorPackCount, 1);
    assert.equal(inspection.project?.resourcePackCount, 0);
    const session = await service.previewBumpVersion(root, 'patch', target);
    assert.equal(session.preview.files.length, 6);
    assert.deepEqual((await data(targetFile)).header.version, [1, 2, 3]);
    reviewed(service, session);
    await service.applyPreview(root, session.preview.id);
    assert.deepEqual((await data(targetFile)).header.version, [1, 2, 4]);
    const consumer = await data(consumerFile);
    assert.deepEqual(consumer.header, beforeConsumer.header);
    assert.deepEqual(consumer.modules, beforeConsumer.modules);
    assert.deepEqual(consumer.dependencies[0].version, [1, 2, 4]);
    assert.deepEqual(consumer.dependencies[1], beforeConsumer.dependencies[1]);
    for (const name of worldFiles) assert.deepEqual((await data(path.join(root, name)))[0].version, [1, 2, 4]);
});

test('UUID previews update selected headers, modules and references with the exact reviewed UUIDs', async t => {
    const { root, service } = await fixture(t);
    const bp = await write(path.join(root, 'behavior_packs', 'BP', 'manifest.json'), pack(1, 'data', [{ uuid: uuid(2), version: [1, 2, 3] }]));
    const rp = await write(path.join(root, 'resource_packs', 'RP', 'manifest.json'), pack(2, 'resources'));
    const world = await write(path.join(root, worldFiles[0]), [{ pack_id: uuid(1), version: [1, 2, 3] }]);
    const session = await service.previewRegenerateUuids(root, root);
    assert.equal(session.result.project?.kind, 'map');
    assert.equal((await data(bp)).header.uuid, uuid(1));
    assert.ok(Object.isFrozen(session.preview));
    assert.ok(Object.isFrozen(session.preview.files[0]));
    reviewed(service, session);
    await service.applyPreview(root, session.preview.id);
    for (const file of session.preview.files) assert.equal(await contents(file.path), file.after);
    const behavior = await data(bp);
    const resource = await data(rp);
    const identifiers = [behavior.header.uuid, behavior.modules[0].uuid, resource.header.uuid, resource.modules[0].uuid];
    assert.equal(new Set(identifiers).size, 4);
    for (const value of identifiers) assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(behavior.dependencies[0].uuid, resource.header.uuid);
    assert.equal((await data(world))[0].pack_id, behavior.header.uuid);
    assert.deepEqual(behavior.header.version, [1, 2, 3]);
});

test('selected directory recursion excludes build outputs; explicit configured locations are still discovered', async t => {
    const { root, service } = await fixture(t);
    const selected = path.join(root, 'mods', 'selected');
    const nested = await write(path.join(selected, 'deep', 'BP', 'manifest.json'), pack(1));
    const ignored = await write(path.join(selected, 'build', 'output', 'manifest.json'), pack(2));
    const sibling = await write(path.join(root, 'mods', 'sibling', 'manifest.json'), pack(3));
    const session = await service.previewBumpVersion(root, 'patch', selected);
    assert.deepEqual(session.preview.files.map(file => file.path), [nested]);
    reviewed(service, session);
    await service.applyPreview(root, session.preview.id);
    assert.deepEqual((await data(ignored)).header.version, [1, 2, 3]);
    assert.deepEqual((await data(sibling)).header.version, [1, 2, 3]);
    const explicit = await write(path.join(root, 'build', 'manifest.json'), pack(4));
    await write(path.join(root, '.mcdev.json'), { included_mod_dirs: ['./build', { path: './mods/sibling', enabled: false }] });
    const inspected = await service.inspect(root);
    assert.equal(inspected.project?.behaviorPackCount, 1);
    assert.equal(inspected.project?.version, '1.2.3');
    assert.ok(await contents(explicit));
});

for (const worldSource of [undefined, 'auto', null, '']) {
    test('world_source_path preserves automatic/disabled behavior: ' + String(worldSource), async t => {
        const { root, service } = await fixture(t);
        await write(path.join(root, 'level.dat'), 'world marker');
        await write(path.join(root, 'manifest.json'), pack(1));
        await write(path.join(root, '.mcdev.json'), worldSource === undefined ? {} : { world_source_path: worldSource });
        assert.equal((await service.inspect(root)).project?.kind, worldSource === null || worldSource === '' ? 'pack' : 'map');
    });
}

test('maps without packs can be inspected but have no manifests to mutate', async t => {
    const { root, service } = await fixture(t);
    await write(path.join(root, 'level.dat'), 'marker');
    assert.equal((await service.inspect(root)).project?.kind, 'map');
    await assert.rejects(service.previewBumpVersion(root, 'patch'), code('invalid_target'));
});

for (const mode of ['manifest', 'world'] as const) {
    test('blocks changes needed by a read-only external ' + mode, async t => {
        const { root, temporary, service } = await fixture(t);
        const file = await write(path.join(root, 'BP', 'manifest.json'), pack(1));
        const external = path.join(temporary, 'read-only-reference');
        if (mode === 'manifest') {
            await write(path.join(external, 'manifest.json'), pack(2, 'data', [{ uuid: uuid(1), version: [1, 2, 3] }]));
            await write(path.join(root, '.mcdev.json'), { included_mod_dirs: ['./BP', '../read-only-reference'] });
        } else {
            await write(path.join(external, worldFiles[0]), [{ pack_id: uuid(1), version: [1, 2, 3] }]);
            await write(path.join(root, '.mcdev.json'), { world_source_path: '../read-only-reference' });
        }
        const before = await contents(file);
        await assert.rejects(service.previewBumpVersion(root, 'patch', path.dirname(file)), code('out_of_scope_reference'));
        await assert.rejects(service.previewRegenerateUuids(root, path.dirname(file)), code('out_of_scope_reference'));
        assert.equal(await contents(file), before);
    });
}

test('rejects malformed JSONC, duplicate keys/UUIDs, invalid versions, overflow and module references before writes', async t => {
    const cases: [string, unknown, string][] = [
        ['syntax', '{', 'invalid_manifest'],
        ['duplicate key', JSON.stringify(pack(1)).replace('"format_version":2', '"format_version":2,"format_version":2'), 'invalid_manifest'],
        ['missing header', { modules: [] }, 'missing_field'],
        ['bad UUID', { ...pack(1), header: { ...pack(1).header, uuid: 'bad' } }, 'invalid_manifest'],
        ['negative version', { ...pack(1), header: { ...pack(1).header, version: [1, -1, 0] } }, 'invalid_manifest'],
        ['floating version', { ...pack(1), header: { ...pack(1).header, version: [1, 1.5, 0] } }, 'invalid_manifest'],
        ['version overflow', { ...pack(1), header: { ...pack(1).header, version: [1, 2, 0xffffffff] } }, 'version_overflow'],
        ['duplicate module UUID', { ...pack(1), modules: [{ type: 'data', uuid: uuid(1), version: [1, 2, 3] }] }, 'duplicate_uuid'],
        ['reference to module', pack(1, 'data', [{ uuid: uuid(1001), version: [1, 2, 3] }]), 'ambiguous_reference']
    ];
    for (const [name, value, expected] of cases) await t.test(name, async child => {
        const { root, service } = await fixture(child);
        const file = await write(path.join(root, 'manifest.json'), value);
        const before = await contents(file);
        await assert.rejects(service.previewBumpVersion(root, 'patch', root), code(expected));
        assert.equal(await contents(file), before);
    });
    await t.test('duplicate pack UUID', async child => {
        const { root, service } = await fixture(child);
        await write(path.join(root, 'A', 'manifest.json'), pack(1));
        await write(path.join(root, 'B', 'manifest.json'), pack(1));
        await assert.rejects(service.inspect(root), code('duplicate_uuid'));
    });
});

test('requires fresh approval when any source, config or affected file set changes', async t => {
    for (const kind of ['source', 'configuration', 'new pack', 'new reference', 'new world list', 'deleted source']) await t.test(kind, async child => {
        const { root, service } = await fixture(child);
        const selected = path.join(root, 'selected');
        const file = await write(path.join(selected, 'manifest.json'), pack(1));
        const session = await service.previewBumpVersion(root, 'patch', selected);
        reviewed(service, session);
        if (kind === 'source') await fs.appendFile(file, '\n// external edit\n');
        if (kind === 'configuration') await write(path.join(root, '.mcdev.json'), { included_mod_dirs: ['./selected'], hot_reload: false });
        if (kind === 'new pack') await write(path.join(selected, 'nested', 'manifest.json'), pack(2));
        if (kind === 'new reference') await write(path.join(root, 'consumer', 'manifest.json'), pack(2, 'data', [{ uuid: uuid(1), version: [1, 2, 3] }]));
        if (kind === 'new world list') await write(path.join(root, worldFiles[0]), [{ pack_id: uuid(1), version: [1, 2, 3] }]);
        if (kind === 'deleted source') await fs.unlink(file);
        await assert.rejects(service.applyPreview(root, session.preview.id), code('preview_stale'));
        if (kind !== 'deleted source') assert.deepEqual((await data(file)).header.version, [1, 2, 3]);
        service.cancelPreview(session.preview.id);
        if (kind !== 'deleted source') {
            const replacement = await service.previewBumpVersion(root, 'patch', selected);
            assert.notEqual(replacement.preview.id, session.preview.id);
            assert.equal(replacement.viewedIndices.size, 0);
            assert.deepEqual((await data(file)).header.version, [1, 2, 3], 'A regenerated preview must not apply itself');
        }
    });
});

test('dirty documents, unsaved configuration, cancellation and disposal cannot apply changes', async t => {
    const { root, service, setDocuments } = await fixture(t);
    const file = await write(path.join(root, 'manifest.json'), pack(1));
    const before = await contents(file);
    const sidebar = {};
    const panel = {};
    service.setConfigurationDirty(sidebar, true);
    service.setConfigurationDirty(panel, true);
    service.setConfigurationDirty(sidebar, false);
    await assert.rejects(service.previewBumpVersion(root, 'patch', root), code('configuration_dirty'));
    service.setConfigurationDirty(panel, false);
    const session = await service.previewBumpVersion(root, 'patch', root);
    reviewed(service, session);
    setDocuments([{ scheme: 'file', fsPath: file, isDirty: true }]);
    await assert.rejects(service.applyPreview(root, session.preview.id), code('documents_dirty'));
    setDocuments([]);
    assert.equal(service.getLastResult(root, root)?.preview, undefined, 'Summary cache must not retain preview contents');
    assert.equal(service.cancelPreview(session.preview.id), true);
    assert.equal(service.getPreviewSession(session.preview.id), undefined);
    assert.equal(service.getPreviewFileByDocumentToken(session.documentToken, 0), undefined);
    await assert.rejects(service.applyPreview(root, session.preview.id), code('invalid_preview'));
    service.dispose();
    await assert.rejects(service.inspect(root), code('service_disposed'));
    assert.equal(await contents(file), before);
});

test('serializes operations across panel consumers and rejects forged preview IDs or roots', async t => {
    const { root, temporary, service } = await fixture(t);
    await write(path.join(root, 'manifest.json'), pack(1));
    const states: boolean[] = [];
    service.onDidChangeState(state => states.push(state.busy));
    const inspection = service.inspect(root);
    await assert.rejects(service.previewBumpVersion(root, 'patch', root), code('busy'));
    await inspection;
    assert.deepEqual(states, [true, false]);
    const session = await service.previewBumpVersion(root, 'patch', root);
    reviewed(service, session);
    await assert.rejects(service.applyPreview(temporary, session.preview.id), code('invalid_preview'));
    await assert.rejects(service.applyPreview(root, 'forged-id'), code('invalid_preview'));
});

test('rejects linked target directories and oversized previews without writes', async t => {
    const { root, temporary, service } = await fixture(t);
    const file = await write(path.join(root, 'manifest.json'), pack(1));
    const linked = path.join(temporary, 'linked-target');
    await fs.symlink(root, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(service.previewBumpVersion(root, 'patch', linked), code('invalid_target'));
    await write(file, { ...pack(1), largeUnchangedField: 'x'.repeat(4 * 1024 * 1024) });
    const before = await contents(file);
    await assert.rejects(service.previewBumpVersion(root, 'patch', root), code('preview_too_large'));
    assert.equal(await contents(file), before);
});


test('preserves explicit whole-preview approval without requiring every diff to be opened', async t => {
    const { root, service } = await fixture(t);
    const file = await write(path.join(root, 'manifest.json'), pack(1));
    const session = await service.previewBumpVersion(root, 'patch', root);
    assert.equal(session.viewedIndices.size, 0);
    await service.applyPreview(root, session.preview.id);
    assert.deepEqual((await data(file)).header.version, [1, 2, 4]);
    await assert.rejects(service.applyPreview(root, session.preview.id), code('invalid_preview'));
});


test('an omitted target retains workspace discovery semantics when applying its preview', async t => {
    const { root, service } = await fixture(t);
    const file = await write(path.join(root, 'manifest.json'), pack(1));
    const unrelatedDeepPack = await write(path.join(root, 'other', 'deep', 'manifest.json'), pack(2));
    const session = await service.previewBumpVersion(root, 'patch');
    assert.equal(session.preview.target, undefined);
    await service.applyPreview(root, session.preview.id);
    assert.deepEqual((await data(file)).header.version, [1, 2, 4]);
    assert.deepEqual((await data(unrelatedDeepPack)).header.version, [1, 2, 3]);
});
