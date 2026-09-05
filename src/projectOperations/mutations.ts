import { randomUUID } from 'crypto';
import { JsonDocument, ValueEdit, Version, VersionField, replaceValues } from './jsonDocument';
import { ProjectSnapshot } from './projectModel';
import { pathKey } from './projectPaths';
import { MutationOperation, ProjectMutationPreview, ProjectOperationError, ProjectPreviewFile, VersionPart } from './types';

export interface PreparedMutation {
    readonly preview: ProjectMutationPreview;
    readonly snapshot: ProjectSnapshot;
    readonly uuidAssignments: ReadonlyMap<string, string>;
}
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;

export function prepareMutation(
    snapshot: ProjectSnapshot,
    operation: MutationOperation,
    part?: VersionPart,
    approvedUuids?: ReadonlyMap<string, string>
): PreparedMutation {
    const targets = snapshot.manifests.filter(manifest => manifest.target);
    if (targets.length === 0) {
        throw new ProjectOperationError('invalid_target', 'The selected target has no manifests to update', { path: snapshot.target });
    }
    const assignments = new Map<string, string>();
    const headerUuids = new Map<string, string>();
    const versions = new Map<string, Version>();
    const used = new Set(snapshot.manifests.flatMap(manifest => [manifest.header, ...manifest.modules].map(ref => ref.uuid)));
    for (const manifest of targets) {
        if (operation === 'bump-version') {
            versions.set(manifest.header.uuid, bumpVersion(manifest.header.version.value, part!, manifest.document.path));
        } else {
            for (const reference of [manifest.header, ...manifest.modules]) {
                let uuid = approvedUuids?.get(reference.uuid);
                if (approvedUuids && !uuid) throw new ProjectOperationError('preview_stale', 'The approved UUID mapping changed');
                if (!uuid) {
                    do { uuid = randomUUID(); } while (used.has(uuid));
                }
                if (used.has(uuid)) throw new ProjectOperationError('preview_stale', 'An approved UUID is already in use');
                used.add(uuid);
                assignments.set(reference.uuid, uuid);
            }
            headerUuids.set(manifest.header.uuid, assignments.get(manifest.header.uuid)!);
        }
    }
    const files: ProjectPreviewFile[] = [];
    let previewBytes = 0;
    const addFile = (document: JsonDocument, edits: ValueEdit[], writable: boolean): void => {
        if (edits.length === 0) return;
        if (!writable) {
            throw new ProjectOperationError('out_of_scope_reference',
                'A read-only external file references the selected Mod and would need updating', { path: document.path });
        }
        const after = replaceValues(document, edits);
        previewBytes += Buffer.byteLength(document.text, 'utf8') + Buffer.byteLength(after, 'utf8');
        if (previewBytes > MAX_PREVIEW_BYTES) {
            throw new ProjectOperationError('preview_too_large', 'Mutation preview exceeds 8 MiB', { path: document.path });
        }
        files.push(Object.freeze({ path: document.path, before: document.text, after }));
    };
    for (const manifest of snapshot.manifests) {
        const edits: ValueEdit[] = [];
        if (manifest.target) {
            for (const reference of [manifest.header, ...manifest.modules]) {
                if (operation === 'bump-version') addVersionEdits(edits, reference.version, versions.get(manifest.header.uuid)!);
                else edits.push({ node: reference.uuidNode, value: assignments.get(reference.uuid)! });
            }
        }
        for (const reference of manifest.dependencies) {
            const uuid = headerUuids.get(reference.uuid);
            if (uuid) edits.push({ node: reference.uuidNode, value: uuid });
            const version = versions.get(reference.uuid);
            if (version) addVersionEdits(edits, reference.version, version);
        }
        addFile(manifest.document, edits, manifest.writable);
    }
    for (const world of snapshot.worlds) {
        const edits: ValueEdit[] = [];
        for (const reference of world.references) {
            const uuid = headerUuids.get(reference.uuid);
            if (uuid) edits.push({ node: reference.uuidNode, value: uuid });
            const version = versions.get(reference.uuid);
            if (version) addVersionEdits(edits, reference.version, version);
        }
        addFile(world.document, edits, world.writable);
    }
    files.sort((left, right) => pathKey(left.path).localeCompare(pathKey(right.path)));
    return {
        snapshot, uuidAssignments: assignments,
        preview: Object.freeze({
            id: randomUUID(), operation, root: snapshot.root, target: snapshot.explicitTarget ? snapshot.target : undefined,
            versionPart: part, files: Object.freeze(files)
        })
    };
}

function addVersionEdits(edits: ValueEdit[], field: VersionField, version: Version): void {
    field.nodes.forEach((node, index) => {
        if (node.value !== version[index]) edits.push({ node, value: version[index] });
    });
}

function bumpVersion(version: Version, part: VersionPart, filePath: string): Version {
    const index = ['major', 'minor', 'patch'].indexOf(part);
    if (index < 0) throw new ProjectOperationError('invalid_version_part', 'Version part must be major, minor, or patch');
    if (version[index] === 0xffffffff) {
        throw new ProjectOperationError('version_overflow', 'The selected version component cannot be increased', { path: filePath });
    }
    return version.map((value, position) => position < index ? value : position === index ? value + 1 : 0) as unknown as Version;
}

export function sameSnapshot(left: ProjectSnapshot, right: ProjectSnapshot): boolean {
    if (left.explicitTarget !== right.explicitTarget || pathKey(left.root) !== pathKey(right.root) || pathKey(left.target) !== pathKey(right.target)
        || left.summary.kind !== right.summary.kind || left.sources.size !== right.sources.size) return false;
    for (const [file, content] of left.sources) if (!right.sources.has(file) || right.sources.get(file) !== content) return false;
    const scope = (snapshot: ProjectSnapshot) => JSON.stringify([
        snapshot.manifests.map(manifest => [pathKey(manifest.document.path), manifest.target, manifest.writable]),
        snapshot.worlds.map(world => [pathKey(world.document.path), world.writable])
    ]);
    return scope(left) === scope(right);
}

export function sameChanges(left: readonly ProjectPreviewFile[], right: readonly ProjectPreviewFile[]): boolean {
    return left.length === right.length && left.every((file, index) =>
        pathKey(file.path) === pathKey(right[index].path) && file.before === right[index].before && file.after === right[index].after);
}
