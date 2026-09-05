import * as fs from 'fs/promises';
import { Node, ParseError, parseTree, printParseErrorCode } from 'jsonc-parser';
import { ProjectOperationError } from './types';

export const MAX_JSON_BYTES = 8 * 1024 * 1024;
export type Version = readonly [number, number, number];
export interface JsonDocument { readonly path: string; readonly text: string; readonly root: Node; }
export interface VersionField { readonly value: Version; readonly nodes: readonly Node[]; }
export interface ValueEdit { readonly node: Node; readonly value: string | number; }

export async function readSource(filePath: string): Promise<string> {
    const handle = await fs.open(filePath, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_JSON_BYTES) {
            throw new ProjectOperationError('invalid_manifest', 'Expected a JSON file no larger than 8 MiB', { path: filePath });
        }
        const chunks: Buffer[] = [];
        let total = 0;
        while (true) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_JSON_BYTES + 1 - total));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > MAX_JSON_BYTES) {
                throw new ProjectOperationError('invalid_manifest', 'JSON file exceeds 8 MiB', { path: filePath });
            }
            chunks.push(chunk.subarray(0, bytesRead));
        }
        const bytes = Buffer.concat(chunks);
        const text = bytes.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(bytes)) {
            throw new ProjectOperationError('invalid_manifest', 'JSON file must contain valid UTF-8', { path: filePath });
        }
        return text;
    } finally {
        await handle.close();
    }
}

export async function readDocument(filePath: string): Promise<JsonDocument> {
    const text = await readSource(filePath);
    const errors: ParseError[] = [];
    // A space keeps node offsets aligned with the original UTF-8 BOM character.
    const input = text.charCodeAt(0) === 0xfeff ? ' ' + text.slice(1) : text;
    const root = parseTree(input, errors, { allowTrailingComma: true });
    if (!root || errors.length > 0) {
        throw new ProjectOperationError('invalid_manifest',
            errors.length ? printParseErrorCode(errors[0].error) + ' at offset ' + errors[0].offset : 'Empty JSON document',
            { path: filePath });
    }
    const document = { path: filePath, text, root };
    checkUniqueProperties(document, root);
    return document;
}

function checkUniqueProperties(document: JsonDocument, node: Node): void {
    if (node.type === 'object') {
        const names = new Set<string>();
        for (const property of node.children ?? []) {
            const name = property.children![0].value as string;
            if (names.has(name)) fail(document, 'Duplicate JSON property: ' + name);
            names.add(name);
        }
    }
    for (const child of node.children ?? []) checkUniqueProperties(document, child);
}

export function fail(document: JsonDocument, message: string, code = 'invalid_manifest'): never {
    throw new ProjectOperationError(code, message, { path: document.path });
}

export function expectType(document: JsonDocument, node: Node | undefined, type: Node['type']): Node {
    if (!node) fail(document, 'A required ' + type + ' field is missing', 'missing_field');
    if (node.type !== type) fail(document, 'Expected ' + type + ' at offset ' + node.offset);
    return node;
}

export function property(document: JsonDocument, object: Node, name: string): Node | undefined {
    expectType(document, object, 'object');
    return object.children?.find(entry => entry.children![0].value === name)?.children?.[1];
}

export function required(document: JsonDocument, object: Node, name: string, type: Node['type']): Node {
    const node = property(document, object, name);
    if (!node) fail(document, 'Missing required field: ' + name, 'missing_field');
    return expectType(document, node, type);
}

export function uuidValue(document: JsonDocument, node: Node): string {
    expectType(document, node, 'string');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(node.value)) {
        fail(document, 'Invalid UUID at offset ' + node.offset);
    }
    return (node.value as string).toLowerCase();
}

export function versionField(document: JsonDocument, node: Node): VersionField {
    expectType(document, node, 'array');
    const nodes = node.children ?? [];
    if (nodes.length !== 3) fail(document, 'A version must contain exactly three non-negative integers');
    for (const part of nodes) {
        expectType(document, part, 'number');
        if (!/^(0|[1-9][0-9]*)$/.test(document.text.slice(part.offset, part.offset + part.length))
            || part.value > 0xffffffff) {
            fail(document, 'Version components must be integers between 0 and 4294967295');
        }
    }
    return { value: nodes.map(part => part.value) as unknown as Version, nodes };
}

export function replaceValues(document: JsonDocument, edits: readonly ValueEdit[]): string {
    let result = document.text;
    let boundary = result.length;
    for (const { node, value } of [...edits].sort((left, right) => right.node.offset - left.node.offset)) {
        if (node.offset + node.length > boundary) fail(document, 'Overlapping JSON edits');
        result = result.slice(0, node.offset) + JSON.stringify(value) + result.slice(node.offset + node.length);
        boundary = node.offset;
    }
    return result;
}
