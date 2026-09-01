import * as path from 'path';
import {
    MutationOperation,
    PROJECT_PROTOCOL_VERSION,
    ProjectDisplaySummary,
    ProjectMutationPreview,
    ProjectOperation,
    ProjectOperationError,
    ProjectOperationResult,
    VersionPart
} from './types';

export type PreviewExpectation = 'optional' | 'required' | 'forbidden';

export function inspectArgs(root: string, target?: string): string[] {
    return withTarget(['project', 'inspect', '--root', root], target, ['--json']);
}

export function regenerateUuidsPreviewArgs(root: string, target?: string): string[] {
    return withTarget(
        ['project', 'regenerate-uuids', '--root', root],
        target,
        ['--preview', '--json']
    );
}

export function bumpVersionPreviewArgs(
    root: string,
    part: VersionPart,
    target?: string
): string[] {
    return withTarget(
        ['project', 'bump-version', '--root', root],
        target,
        ['--part', part, '--preview', '--json']
    );
}

export function applyPreviewArgs(root: string): string[] {
    return ['project', 'apply-preview', '--root', root, '--json'];
}

export function parseProjectProtocol(
    output: string,
    requestedOperation: ProjectOperation,
    exitCode: number,
    stderr = '',
    previewExpectation: PreviewExpectation = 'optional'
): ProjectOperationResult {
    const text = output.replace(/^\uFEFF/, '').trim();
    if (!text) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            stderr.trim() || 'mcdk did not return a JSON response',
            { exitCode }
        );
    }

    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            'mcdk returned invalid JSON',
            { exitCode, cause: error }
        );
    }

    if (!isRecord(value) || value.protocol_version !== PROJECT_PROTOCOL_VERSION) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            `Unsupported mcdk project protocol (expected ${PROJECT_PROTOCOL_VERSION})`,
            { exitCode }
        );
    }

    if (value.ok !== true) {
        const protocolError = isRecord(value.error) ? value.error : undefined;
        const code = stringValue(protocolError?.code) || 'project_operation_failed';
        const message = stringValue(protocolError?.message)
            || stderr.trim()
            || `mcdk project operation failed with exit code ${exitCode}`;
        throw new ProjectOperationError(code, message, {
            path: stringValue(protocolError?.path),
            exitCode
        });
    }

    if (exitCode !== 0) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            `mcdk returned success with exit code ${exitCode}`,
            { exitCode }
        );
    }

    const operation = normalizeOperation(value.operation);
    if (operation !== requestedOperation) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            `mcdk returned operation ${String(value.operation)}, expected ${requestedOperation}`,
            { exitCode }
        );
    }

    if (!isRecord(value.project)) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            'mcdk success response is missing a project object',
            { exitCode }
        );
    }
    const modifiedFiles = requiredStringArray(value.modified_files);
    if (!modifiedFiles) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            'mcdk success response has an invalid modified_files array',
            { exitCode }
        );
    }
    const warnings = requiredStringArray(value.warnings);
    if (!warnings) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            'mcdk success response has an invalid warnings array',
            { exitCode }
        );
    }
    if (
        !Object.prototype.hasOwnProperty.call(value, 'archive_path')
        || value.archive_path !== null
    ) {
        throw new ProjectOperationError(
            'protocol_mismatch',
            'mcdk project protocol v1 success response must contain archive_path: null',
            { exitCode }
        );
    }

    const previewValue = value.preview;
    let preview: ProjectMutationPreview | undefined;
    if (previewValue !== undefined && previewValue !== null) {
        if (previewExpectation === 'forbidden') {
            throw protocolError('mcdk returned an unexpected mutation preview', exitCode);
        }
        preview = parseMutationPreview(previewValue, requestedOperation, exitCode);
    } else if (previewExpectation === 'required') {
        throw protocolError('mcdk success response is missing a mutation preview', exitCode);
    }

    const rawProject = value.project;
    const project = normalizeProjectSummary(rawProject, warnings);
    return {
        operation,
        project,
        modifiedFiles,
        warnings,
        preview,
        rawProject
    };
}

export function normalizeProjectSummary(
    raw: Readonly<Record<string, unknown>>,
    operationWarnings: readonly string[] = []
): ProjectDisplaySummary {
    const kind = normalizeKind(raw.kind ?? raw.project_type ?? raw.projectType ?? raw.type);
    const behaviorPacks = arrayValue(raw.behavior_packs ?? raw.behaviorPacks);
    const resourcePacks = arrayValue(raw.resource_packs ?? raw.resourcePacks);
    const issues = uniqueStrings([
        ...stringArray(raw.issues),
        ...stringArray(raw.problems),
        ...stringArray(raw.scan_issues ?? raw.scanIssues)
    ]);
    const warnings = uniqueStrings([
        ...stringArray(raw.warnings),
        ...operationWarnings
    ]);
    const manifestVersions = uniqueStrings(
        arrayValue(raw.manifests)
            .filter(isRecord)
            .map(manifest => normalizeVersion(manifest.version))
            .filter((version): version is string => version !== undefined)
    );

    return {
        name: stringValue(raw.name ?? raw.project_name ?? raw.projectName)
            || inferName(stringValue(raw.root ?? raw.project_root ?? raw.projectRoot)),
        kind,
        behaviorPackCount: numberValue(
            raw.behavior_pack_count ?? raw.behaviorPackCount,
            behaviorPacks.length
        ),
        resourcePackCount: numberValue(
            raw.resource_pack_count ?? raw.resourcePackCount,
            resourcePacks.length
        ),
        version: normalizeVersion(raw.version ?? raw.project_version ?? raw.projectVersion)
            ?? (manifestVersions.length === 1 ? manifestVersions[0] : undefined),
        issues: issues.length > 0 ? issues : undefined,
        warnings: warnings.length > 0 ? warnings : undefined
    };
}

function withTarget(prefix: string[], target: string | undefined, suffix: string[]): string[] {
    if (target) {
        prefix.push('--target', target);
    }
    prefix.push(...suffix);
    return prefix;
}

function parseMutationPreview(
    value: unknown,
    requestedOperation: ProjectOperation,
    exitCode: number
): ProjectMutationPreview {
    if (!isRecord(value)) {
        throw protocolError('mcdk returned an invalid mutation preview', exitCode);
    }
    const id = stringValue(value.id);
    const operation = normalizeMutationOperation(value.operation);
    const root = stringValue(value.root);
    const target = value.target === null || value.target === undefined
        ? undefined
        : stringValue(value.target);
    const opaqueApproval = stringValue(value.opaque_approval);
    if (
        !id
        || !operation
        || operation !== requestedOperation
        || !root
        || (value.target !== null && value.target !== undefined && !target)
        || !opaqueApproval
        || !Array.isArray(value.files)
    ) {
        throw protocolError('mcdk returned an invalid mutation preview', exitCode);
    }

    const files = value.files.map(file => {
        if (!isRecord(file)) {
            throw protocolError('mcdk returned an invalid preview file', exitCode);
        }
        const filePath = stringValue(file.path);
        if (!filePath || typeof file.before !== 'string' || typeof file.after !== 'string') {
            throw protocolError('mcdk returned an invalid preview file', exitCode);
        }
        return { path: filePath, before: file.before, after: file.after };
    });

    const versionPart = value.version_part === null || value.version_part === undefined
        ? undefined
        : normalizeVersionPart(value.version_part);
    if (
        (operation === 'bump-version' && !versionPart)
        || (value.version_part !== null && value.version_part !== undefined && !versionPart)
    ) {
        throw protocolError('mcdk returned an invalid preview version_part', exitCode);
    }

    return {
        id,
        operation,
        root,
        target,
        versionPart,
        files,
        opaqueApproval,
        protocolValue: value
    };
}

function protocolError(message: string, exitCode: number): ProjectOperationError {
    return new ProjectOperationError('protocol_mismatch', message, { exitCode });
}

function normalizeOperation(value: unknown): ProjectOperation | undefined {
    switch (value) {
        case 'inspect':
        case 'regenerate-uuids':
        case 'bump-version':
        case 'apply-preview':
            return value;
        default:
            return undefined;
    }
}

function normalizeMutationOperation(value: unknown): MutationOperation | undefined {
    return value === 'regenerate-uuids' || value === 'bump-version' ? value : undefined;
}

function normalizeVersionPart(value: unknown): VersionPart | undefined {
    return value === 'patch' || value === 'minor' || value === 'major' ? value : undefined;
}

function normalizeKind(value: unknown): ProjectDisplaySummary['kind'] {
    const normalized = stringValue(value)?.toLowerCase().replace(/[ _-]/g, '');
    if (!normalized) return 'unknown';
    if (normalized.includes('map') || normalized.includes('world')) return 'map';
    if (normalized === 'pack' || normalized === 'singlepack') return 'pack';
    if (normalized.includes('addon') || normalized.includes('multi')) return 'addon';
    return 'unknown';
}

function normalizeVersion(value: unknown): string | undefined {
    if (typeof value === 'string' && value.trim()) {
        return value.trim();
    }
    if (Array.isArray(value) && value.length === 3 && value.every(Number.isInteger)) {
        return value.join('.');
    }
    if (isRecord(value)) {
        const major = value.major;
        const minor = value.minor;
        const patch = value.patch;
        if ([major, minor, patch].every(Number.isInteger)) {
            return `${major}.${minor}.${patch}`;
        }
    }
    return undefined;
}

function inferName(root: string | undefined): string | undefined {
    return root ? path.basename(path.normalize(root)) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string')
        : [];
}

function requiredStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        return undefined;
    }
    return value;
}

function arrayValue(value: unknown): readonly unknown[] {
    return Array.isArray(value) ? value : [];
}

function numberValue(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0
        ? value
        : fallback;
}

function uniqueStrings(values: readonly string[]): string[] {
    return [...new Set(values)];
}
