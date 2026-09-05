import * as fs from 'fs/promises';
import * as path from 'path';
import { Node } from 'jsonc-parser';
import {
    JsonDocument, VersionField, expectType, fail, property, readDocument, required, uuidValue, versionField
} from './jsonDocument';
import { assertPlainPath, containsPath, isMissing, pathKey, projectDirectory } from './projectPaths';
import { ProjectDisplaySummary, ProjectOperationError } from './types';

export interface PackReference { readonly uuid: string; readonly uuidNode: Node; readonly version: VersionField; }
export interface Manifest {
    readonly document: JsonDocument;
    readonly header: PackReference;
    readonly modules: readonly PackReference[];
    readonly dependencies: readonly PackReference[];
    readonly kind: 'behavior' | 'resource' | 'unknown';
    readonly target: boolean;
    readonly writable: boolean;
}
export interface WorldList {
    readonly document: JsonDocument;
    readonly references: readonly PackReference[];
    readonly writable: boolean;
}
export interface ProjectSnapshot {
    readonly root: string;
    readonly target: string;
    readonly explicitTarget: boolean;
    readonly summary: ProjectDisplaySummary;
    readonly manifests: readonly Manifest[];
    readonly worlds: readonly WorldList[];
    readonly sources: ReadonlyMap<string, string | null>;
}

const WORLD_LISTS = [
    'world_behavior_packs.json', 'world_resource_packs.json',
    'netease_world_behavior_packs.json', 'netease_world_resource_packs.json'
];
const GENERATED_DIRECTORIES = new Set([
    '.git', '.hg', '.svn', '.mcdk', '.mcdev', '.vscode', 'node_modules', 'build', 'out', 'dist',
    'target', '.cache', '.pytest_cache', '.mypy_cache', '.ruff_cache', '__pycache__'
]);
const MAX_PROJECT_SOURCE_BYTES = 16 * 1024 * 1024;

export async function loadProject(root: string, target?: string): Promise<ProjectSnapshot> {
    const workspace = await projectDirectory(root);
    const selected = target === undefined ? workspace : await projectDirectory(target);
    return new ProjectReader(workspace, selected, target !== undefined).read();
}

class ProjectReader {
    private readonly candidates = new Map<string, string>();
    private readonly sources = new Map<string, string | null>();
    private readonly warnings = new Set<string>();
    private readonly worldRoots = new Map<string, string>();
    private sourceBytes = 0;
    private targetIsWorld = false;

    constructor(private readonly root: string, private readonly target: string, private readonly explicit: boolean) {}

    async read(): Promise<ProjectSnapshot> {
        const config = await this.optionalDocument(path.join(this.root, '.mcdev.json'));
        await this.scanLocation(this.root, true);
        if (config) await this.scanConfiguredMods(config);
        await this.scanLocation(this.target, true);
        if (this.explicit) await this.scanTargetTree(this.target);
        await this.discoverWorlds(config);
        const manifests: Manifest[] = [];
        for (const file of [...this.candidates.values()].sort()) {
            const document = await this.document(file);
            manifests.push(parseManifest(document, containsPath(this.target, file), this.writable(file)));
        }
        const worlds: WorldList[] = [];
        for (const directory of this.worldRoots.values()) {
            for (const name of WORLD_LISTS) {
                const document = await this.optionalDocument(path.join(directory, name));
                if (!document) continue;
                expectType(document, document.root, 'array');
                worlds.push({
                    document,
                    references: (document.root.children ?? []).map(entry => parseReference(document, entry, 'pack_id')),
                    writable: this.writable(document.path)
                });
            }
        }
        validateReferences(manifests, worlds);
        const selected = manifests.filter(manifest => manifest.target);
        if (selected.length === 0 && !this.targetIsWorld) {
            throw new ProjectOperationError(this.explicit ? 'invalid_target' : 'invalid_project',
                'No manifest.json or gameplay-map content was found in the selected directory', { path: this.target });
        }
        const versions = new Set(selected.map(manifest => manifest.header.version.value.join('.')));
        const warnings = [...this.warnings];
        return {
            root: this.root, target: this.target, explicitTarget: this.explicit, manifests, worlds, sources: this.sources,
            summary: {
                name: path.basename(this.target) || 'project',
                kind: this.targetIsWorld ? 'map' : selected.length === 1 ? 'pack' : 'addon',
                behaviorPackCount: selected.filter(manifest => manifest.kind === 'behavior').length,
                resourcePackCount: selected.filter(manifest => manifest.kind === 'resource').length,
                version: versions.size === 1 ? [...versions][0] : undefined,
                warnings: warnings.length ? warnings : undefined
            }
        };
    }

    private writable(file: string): boolean {
        return containsPath(this.root, file) || containsPath(this.target, file);
    }

    private async document(file: string): Promise<JsonDocument> {
        await assertPlainPath(file);
        const document = await readDocument(file);
        const key = pathKey(file);
        if (!this.sources.has(key)) this.sourceBytes += Buffer.byteLength(document.text, 'utf8');
        if (this.sourceBytes > MAX_PROJECT_SOURCE_BYTES) {
            throw new ProjectOperationError('preview_too_large', 'Project JSON sources exceed 16 MiB', { path: file });
        }
        this.sources.set(key, document.text);
        return document;
    }

    private async optionalDocument(file: string): Promise<JsonDocument | undefined> {
        try {
            await fs.lstat(file);
        } catch (error) {
            if (!isMissing(error)) throw error;
            this.sources.set(pathKey(file), null);
            return undefined;
        }
        return this.document(file);
    }

    private async plainEntry(file: string, kind: 'file' | 'directory'): Promise<boolean> {
        try {
            await assertPlainPath(file);
            const stat = await fs.lstat(file);
            return kind === 'file' ? stat.isFile() : stat.isDirectory();
        } catch (error) {
            if (isMissing(error)) return false;
            if (error instanceof ProjectOperationError && error.code === 'invalid_target') {
                this.warnings.add('Skipped linked path: ' + file);
                return false;
            }
            throw error;
        }
    }

    private async childDirectories(directory: string, excludeGenerated: boolean): Promise<string[]> {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        return entries.filter(entry => !entry.isSymbolicLink() && entry.isDirectory()
            && (!excludeGenerated || !GENERATED_DIRECTORIES.has(entry.name.toLowerCase())))
            .map(entry => path.join(directory, entry.name)).sort();
    }

    private async addManifest(directory: string): Promise<void> {
        const file = path.join(directory, 'manifest.json');
        if (await this.plainEntry(file, 'file')) this.candidates.set(pathKey(file), file);
    }

    private async scanLocation(directory: string, excludeGenerated: boolean): Promise<void> {
        if (!await this.plainEntry(directory, 'directory')) {
            this.warnings.add('Configured directory is missing or linked: ' + directory);
            return;
        }
        await this.addManifest(directory);
        for (const child of await this.childDirectories(directory, excludeGenerated)) await this.addManifest(child);
        for (const name of ['behavior_packs', 'resource_packs']) {
            const container = path.join(directory, name);
            if (!await this.plainEntry(container, 'directory')) continue;
            for (const child of await this.childDirectories(container, false)) await this.addManifest(child);
        }
    }

    private async scanTargetTree(directory: string): Promise<void> {
        await this.addManifest(directory);
        for (const child of await this.childDirectories(directory, true)) await this.scanTargetTree(child);
    }

    private async scanConfiguredMods(config: JsonDocument): Promise<void> {
        const included = property(config, config.root, 'included_mod_dirs');
        if (!included) return;
        expectType(config, included, 'array');
        for (const entry of included.children ?? []) {
            let configured: string;
            if (entry.type === 'string') {
                configured = entry.value;
            } else {
                expectType(config, entry, 'object');
                const enabled = property(config, entry, 'enabled');
                if (enabled && !expectType(config, enabled, 'boolean').value) continue;
                const directory = property(config, entry, 'path');
                configured = directory ? expectType(config, directory, 'string').value : './';
            }
            const resolved = path.resolve(this.root, configured);
            // Explicitly configured locations may themselves be named build or dist.
            await this.scanLocation(resolved, pathKey(resolved) === pathKey(this.root));
        }
    }

    private async isWorld(directory: string): Promise<boolean> {
        for (const file of ['level.dat', ...WORLD_LISTS]) {
            if (await this.plainEntry(path.join(directory, file), 'file')) return true;
        }
        return this.plainEntry(path.join(directory, 'db'), 'directory');
    }

    private async discoverWorlds(config: JsonDocument | undefined): Promise<void> {
        const world = config ? property(config, config.root, 'world_source_path') : undefined;
        if (world && world.type !== 'null' && world.type !== 'string') {
            fail(config!, 'world_source_path must be a path string, auto, or null', 'invalid_project');
        }
        const disabled = world?.type === 'null' || world?.value === '';
        const configured = world?.type === 'string' && world.value !== '' && world.value !== 'auto'
            ? path.resolve(this.root, world.value) : undefined;
        if (configured) {
            if (await this.plainEntry(configured, 'directory')) {
                this.worldRoots.set(pathKey(configured), configured);
                if (this.writable(configured)) await this.scanLocation(configured, true);
                else this.warnings.add('External world source is read-only: ' + configured);
                this.targetIsWorld = containsPath(this.target, configured);
            } else this.warnings.add('Configured world source is missing or linked: ' + configured);
        } else if (!disabled && await this.isWorld(this.root)) {
            this.worldRoots.set(pathKey(this.root), this.root);
            this.targetIsWorld = pathKey(this.root) === pathKey(this.target);
        }
        if (this.explicit && pathKey(this.target) !== pathKey(this.root) && await this.isWorld(this.target)) {
            this.worldRoots.set(pathKey(this.target), this.target);
            this.targetIsWorld = true;
        }
    }
}

function parseReference(document: JsonDocument, node: Node, key: 'uuid' | 'pack_id'): PackReference {
    const uuidNode = required(document, node, key, 'string');
    return {
        uuidNode, uuid: uuidValue(document, uuidNode),
        version: versionField(document, required(document, node, 'version', 'array'))
    };
}

function parseManifest(document: JsonDocument, target: boolean, writable: boolean): Manifest {
    const header = required(document, document.root, 'header', 'object');
    const name = required(document, header, 'name', 'string');
    if (name.value.length === 0) fail(document, 'The manifest name must not be empty');
    const entries = required(document, document.root, 'modules', 'array').children ?? [];
    if (entries.length === 0) fail(document, 'At least one module is required', 'missing_field');
    const moduleTypes = entries.map(entry => {
        const type = required(document, entry, 'type', 'string').value as string;
        if (type.length === 0) fail(document, 'The module type must not be empty');
        return type === 'resources' ? 'resource' : 'behavior';
    });
    const dependencies = property(document, document.root, 'dependencies');
    if (dependencies) expectType(document, dependencies, 'array');
    return {
        document, target, writable, header: parseReference(document, header, 'uuid'),
        modules: entries.map(entry => parseReference(document, entry, 'uuid')),
        dependencies: (dependencies?.children ?? [])
            .filter(entry => property(document, entry, 'uuid') !== undefined)
            .map(entry => parseReference(document, entry, 'uuid')),
        kind: moduleTypes.every(type => type === 'resource') ? 'resource'
            : moduleTypes.every(type => type === 'behavior') ? 'behavior' : 'unknown'
    };
}

function validateReferences(manifests: readonly Manifest[], worlds: readonly WorldList[]): void {
    const identifiers = new Map<string, { path: string; header: boolean }>();
    for (const manifest of manifests) {
        for (const [index, reference] of [manifest.header, ...manifest.modules].entries()) {
            const previous = identifiers.get(reference.uuid);
            if (previous) fail(manifest.document, 'Duplicate UUID also used in ' + previous.path, 'duplicate_uuid');
            identifiers.set(reference.uuid, { path: manifest.document.path, header: index === 0 });
        }
    }
    for (const item of [...manifests.map(manifest => ({ document: manifest.document, references: manifest.dependencies })), ...worlds]) {
        for (const reference of item.references) {
            if (identifiers.get(reference.uuid)?.header === false) {
                fail(item.document, 'A pack reference points to a module UUID', 'ambiguous_reference');
            }
        }
    }
}
