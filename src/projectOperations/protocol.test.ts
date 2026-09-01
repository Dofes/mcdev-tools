import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type * as childProcess from 'node:child_process';
import {
    applyPreviewArgs,
    bumpVersionPreviewArgs,
    inspectArgs,
    parseProjectProtocol,
    regenerateUuidsPreviewArgs
} from './protocol';
import { ProjectOperationsService } from './service';
import { ProjectOperationError } from './types';

const project = {
    root: 'C:/workspace',
    name: 'Demo',
    type: 'addon',
    behavior_pack_count: 1,
    resource_pack_count: 1
};

test('builds target-aware project protocol arguments without shell quoting', () => {
    const root = 'C:\\工作区\\Demo';
    const target = 'D:\\外部 Mod\\Pack';
    assert.deepEqual(inspectArgs(root, target), [
        'project', 'inspect', '--root', root, '--target', target, '--json'
    ]);
    assert.deepEqual(regenerateUuidsPreviewArgs(root, target), [
        'project', 'regenerate-uuids', '--root', root, '--target', target, '--preview', '--json'
    ]);
    assert.deepEqual(bumpVersionPreviewArgs(root, 'minor', target), [
        'project', 'bump-version', '--root', root, '--target', target,
        '--part', 'minor', '--preview', '--json'
    ]);
    assert.deepEqual(applyPreviewArgs(root), [
        'project', 'apply-preview', '--root', root, '--json'
    ]);
});

test('parses protocol v1 and normalizes the CLI project summary', () => {
    const result = parseProjectProtocol(JSON.stringify(successEnvelope('inspect', {
        project: {
            root: 'D:\\Projects\\示例',
            type: 'single_pack',
            behavior_pack_count: 1,
            resource_pack_count: 0,
            manifests: [{ version: [1, 2, 3] }],
            warnings: ['outside path ignored']
        }
    })), 'inspect', 0, '', 'forbidden');

    assert.deepEqual(result.project, {
        name: '示例',
        kind: 'pack',
        behaviorPackCount: 1,
        resourcePackCount: 0,
        version: '1.2.3',
        issues: undefined,
        warnings: ['outside path ignored']
    });
});

test('validates and retains the exact preview object for apply-preview stdin', () => {
    const rawPreview = previewValue('preview-1', 'bump-version', 'minor');
    const result = parseProjectProtocol(JSON.stringify(successEnvelope('bump-version', {
        preview: rawPreview
    })), 'bump-version', 0, '', 'required');

    assert.equal(result.preview?.id, 'preview-1');
    assert.equal(result.preview?.versionPart, 'minor');
    assert.deepEqual(result.preview?.files, [{
        path: 'C:/workspace/BP/manifest.json',
        before: '{"version":[1,0,0]}',
        after: '{"version":[1,1,0]}'
    }]);
    assert.deepEqual(result.preview?.protocolValue, rawPreview);

    assert.throws(
        () => parseProjectProtocol(JSON.stringify(successEnvelope('bump-version')),
            'bump-version', 0, '', 'required'),
        isProtocolMismatch
    );
    assert.throws(
        () => parseProjectProtocol(JSON.stringify(successEnvelope('inspect', {
            preview: rawPreview
        })), 'inspect', 0, '', 'forbidden'),
        isProtocolMismatch
    );
});

test('preserves stable protocol errors and rejects malformed envelopes', () => {
    assert.throws(
        () => parseProjectProtocol(JSON.stringify({
            protocol_version: 1,
            ok: false,
            operation: 'apply-preview',
            error: { code: 'preview_stale', message: 'source changed', path: 'D:/workspace/manifest.json' }
        }), 'apply-preview', 1),
        (error: unknown) => error instanceof ProjectOperationError
            && error.code === 'preview_stale'
            && error.path === 'D:/workspace/manifest.json'
    );
    assert.throws(
        () => parseProjectProtocol(JSON.stringify({
            protocol_version: 2,
            ok: true,
            operation: 'inspect'
        }), 'inspect', 0),
        isProtocolMismatch
    );

    const valid = successEnvelope('inspect');
    for (const malformed of [
        { ...valid, project: undefined },
        { ...valid, modified_files: [42] },
        { ...valid, warnings: 'none' },
        { ...valid, archive_path: undefined },
        { ...valid, archive_path: 'D:/unexpected.zip' }
    ]) {
        assert.throws(
            () => parseProjectProtocol(JSON.stringify(malformed), 'inspect', 0),
            isProtocolMismatch
        );
    }
});

test('service is globally single-flight and caches by workspace plus target', async () => {
    let release: (() => void) | undefined;
    const spawnCalls: Array<{ args: readonly string[]; shell: unknown }> = [];
    const fakeSpawn = ((
        _command: string,
        args: readonly string[],
        options: childProcess.SpawnOptions
    ) => {
        const child = fakeChild(false);
        spawnCalls.push({ args, shell: options.shell });
        release = () => finishChild(child, successEnvelope('inspect'));
        return child;
    }) as typeof childProcess.spawn;
    const service = new ProjectOperationsService({
        executablePath: 'C:\\extension\\mcdk.exe',
        exists: () => true,
        spawn: fakeSpawn
    });
    const states: boolean[] = [];
    service.onDidChangeState(state => states.push(state.busy));

    const first = service.inspect('C:\\workspace', 'D:\\external-a');
    await assert.rejects(
        service.inspect('C:\\workspace', 'D:\\external-b'),
        (error: unknown) => error instanceof ProjectOperationError && error.code === 'backend_busy'
    );
    release!();
    const result = await first;

    assert.equal(result.project?.kind, 'addon');
    assert.equal(service.getLastResult('C:\\workspace', 'D:\\external-a')?.project?.kind, 'addon');
    assert.equal(service.getLastResult('C:\\workspace', 'D:\\external-b'), undefined);
    assert.deepEqual(states, [true, false]);
    assert.equal(spawnCalls[0].shell, false);
    assert.deepEqual(spawnCalls[0].args, inspectArgs('C:\\workspace', 'D:\\external-a'));
});

test('service writes only the retained preview object to apply-preview stdin', async () => {
    const inputs: string[] = [];
    let call = 0;
    const fakeSpawn = ((
        _command: string,
        _args: readonly string[],
        options: childProcess.SpawnOptions
    ) => {
        const withInput = options.stdio instanceof Array && options.stdio[0] === 'pipe';
        const child = fakeChild(withInput);
        if (child.stdin) {
            child.stdin.on('data', chunk => inputs.push(Buffer.from(chunk).toString('utf8')));
        }
        const current = call++;
        queueMicrotask(() => finishChild(
            child,
            current === 0
                ? successEnvelope('bump-version', {
                    preview: previewValue('preview-stdin', 'bump-version', 'patch')
                })
                : successEnvelope('apply-preview', {
                    modified_files: ['C:/workspace/BP/manifest.json']
                })
        ));
        return child;
    }) as typeof childProcess.spawn;
    const service = new ProjectOperationsService({
        executablePath: 'C:\\extension\\mcdk.exe',
        exists: () => true,
        spawn: fakeSpawn
    });

    const session = await service.previewBumpVersion('C:\\workspace', 'patch', 'C:\\workspace\\BP');
    await service.applyPreview('C:\\workspace', session.preview.id);
    const parsedInput = JSON.parse(inputs.join('').trim());

    assert.deepEqual(parsedInput, previewValue('preview-stdin', 'bump-version', 'patch'));
    assert.equal(service.getPreviewSession(session.preview.id), undefined);
});

test('service shares unsaved Webview configuration state across providers', () => {
    const service = new ProjectOperationsService({
        executablePath: 'C:\\extension\\mcdk.exe',
        exists: () => true
    });
    const firstProvider = {};
    const secondProvider = {};
    service.setConfigurationDirty(firstProvider, true);
    service.setConfigurationDirty(secondProvider, true);
    service.setConfigurationDirty(firstProvider, false);
    assert.equal(service.configurationDirty, true);
    service.setConfigurationDirty(secondProvider, false);
    assert.equal(service.configurationDirty, false);
});

function successEnvelope(operation: string, overrides: Record<string, unknown> = {}) {
    return {
        protocol_version: 1,
        ok: true,
        operation,
        project,
        modified_files: [],
        archive_path: null,
        warnings: [],
        preview: null,
        ...overrides
    };
}

function previewValue(
    id: string,
    operation: 'bump-version' | 'regenerate-uuids',
    versionPart?: 'patch' | 'minor' | 'major'
) {
    return {
        id,
        operation,
        root: 'C:/workspace',
        target: 'C:/workspace/BP',
        version_part: versionPart ?? null,
        files: [{
            path: 'C:/workspace/BP/manifest.json',
            before: '{"version":[1,0,0]}',
            after: '{"version":[1,1,0]}'
        }],
        opaque_approval: `approval-${id}`
    };
}

function fakeChild(withInput: boolean): childProcess.ChildProcess {
    const child = new EventEmitter() as childProcess.ChildProcess;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = withInput ? new PassThrough() : null;
    child.kill = (() => true) as childProcess.ChildProcess['kill'];
    return child;
}

function finishChild(child: childProcess.ChildProcess, envelope: unknown): void {
    (child.stdout as PassThrough).end(JSON.stringify(envelope));
    (child.stderr as PassThrough).end();
    child.emit('close', 0);
}

function isProtocolMismatch(error: unknown): boolean {
    return error instanceof ProjectOperationError && error.code === 'protocol_mismatch';
}
