import { MultiscalesAttrsSchema } from '@developmentseed/geozarr';
import {
  type DataType,
  type Group,
  NotFoundError,
  open,
  root,
  type Array as ZarrArray,
} from 'zarrita';
import { openZarrStore } from '../storage/open.js';
import type { OpenZarrStoreOptions, ZarrStore, ZarrStoreInput } from '../storage/types.js';
import { type MetadataReadResult, readStoreMetadata } from './metadata.js';

/** An array or group node opened by Zarrita. This type adds no rendering interpretation. */
export type ZarrNode = ZarrArray<DataType, ZarrStore> | Group<ZarrStore>;

/**
 * Lists arrays and multiscale groups using metadata alone.
 * A field is our application's name for an array or multiscale group offered for selection.
 * Paths come from Zarrita's contents method and any backend listPaths method.
 * Results keep listing order with duplicate paths removed.
 * A multiscale group is listed once rather than listing its levels and helper arrays again.
 * Other arrays are included without guessing whether they hold coordinates or renderable values.
 * An exact array or multiscale path is opened without enumerating other fields.
 * Coordinate interpretation and renderer checks happen after selection.
 * @param options.path - Restricts discovery to this array or group. Paths are relative to the store root.
 * @throws If a group cannot list its children. Pass an explicit field path instead.
 * @throws If metadata is malformed or a request fails or is cancelled.
 */
export async function discoverZarrFields(
  input: ZarrStore,
  options: { readonly path?: string; readonly signal?: AbortSignal } = {},
): Promise<readonly ZarrNode[]> {
  const metadataResult = await readStoreMetadata(input, options.signal);
  return discoverStoreFields(metadataResult, options.path, options.signal);
}

/**
 * Opens an explicit array or multiscale group without requiring a path listing.
 * Omit field to select the only discovered field. Multiple fields require an explicit choice.
 * The returned node keeps the opened store and its extensions for later chunk reads.
 * This call reads metadata only and does not retain the opening signal.
 * @param options.field - Path relative to the store root. Use '.' to select the root explicitly.
 * @throws If no field is found or the selection is ambiguous or points to an ordinary group.
 * @throws If metadata is malformed or a request fails or is cancelled.
 */
export async function openZarrField(
  input: ZarrStore,
  options: { readonly field?: string; readonly signal?: AbortSignal } = {},
): Promise<ZarrNode> {
  const metadataResult = await readStoreMetadata(input, options.signal);
  if (options.field !== undefined) {
    const node = await openNode(metadataResult, options.field, options.signal);
    if (isFieldCandidate(node)) {
      return node;
    }
    throw new Error(
      `Selected group ${node.path} is not a multiscale field. Select an array or field inside it.`,
    );
  }

  const fields = await discoverStoreFields(metadataResult, undefined, options.signal);
  const [field] = fields;
  if (fields.length !== 1 || !field) {
    const paths = fields.map((node) => node.path).join(', ');
    throw new Error(
      fields.length
        ? `Multiple Zarr fields are available: ${paths}. Set field to select one.`
        : 'No Zarr fields were found. Set field to an array or multiscale group path.',
    );
  }
  return field;
}

/**
 * Lists multiscale groups from a root URL or an opened store.
 * Array values and coordinate chunks are not read.
 * Use {@link discoverZarrFields} on an opened store to include ordinary arrays.
 */
export async function discoverMultiscaleFields(
  input: ZarrStoreInput,
  options: OpenZarrStoreOptions = {},
): Promise<readonly { path: string; attributes: Record<string, unknown> }[]> {
  const store = await openZarrStore(input, {
    ...options,
    ...(typeof input === 'string' && { retry: options.retry ?? true }),
  });
  const fields = await discoverZarrFields(store, options.signal ? { signal: options.signal } : {});
  return fields.flatMap((node) =>
    node.kind === 'group' ? [{ path: node.path.slice(1) || '.', attributes: node.attrs }] : [],
  );
}

/** Discovers fields using metadata already read for this operation. */
export async function discoverStoreFields(
  metadataResult: MetadataReadResult,
  path?: string,
  signal?: AbortSignal,
): Promise<readonly ZarrNode[]> {
  signal?.throwIfAborted();
  const selectedPath = resolveNodePath(metadataResult.store, path ?? '.');
  let selectedNode: ZarrNode | undefined;
  if (path !== undefined) {
    selectedNode = await openNode(metadataResult, path, signal).catch((error: unknown) => {
      // A collection prefix can have children without its own group document.
      if (
        error instanceof NotFoundError &&
        (metadataResult.store.contents || metadataResult.store.listPaths)
      ) {
        return undefined;
      }
      throw error;
    });
    if (selectedNode && isFieldCandidate(selectedNode)) {
      return [selectedNode];
    }
  }
  const pathPrefix = selectedPath === '/' ? '' : selectedPath;
  const contents = metadataResult.store.contents?.();
  const backendPaths = metadataResult.store.listPaths?.();
  const listedPaths =
    contents || backendPaths
      ? [...(contents?.map((node) => node.path) ?? []), ...(backendPaths ?? [])]
      : undefined;
  if (!listedPaths) {
    const node = selectedNode ?? (await openNode(metadataResult, selectedPath, signal));
    if (isFieldCandidate(node)) {
      return [node];
    }
    throw new Error(
      'Field discovery requires consolidated metadata or a store path listing. Set field to an explicit array or multiscale group path.',
    );
  }
  const nodeKindsByPath = new Map(
    contents?.map((node) => [resolveNodePath(metadataResult.store, node.path), node.kind]),
  );
  const paths = [
    ...new Set(listedPaths.map((entry) => resolveNodePath(metadataResult.store, entry))),
  ].filter((entry) => !pathPrefix || entry === pathPrefix || entry.startsWith(`${pathPrefix}/`));
  const fields: ZarrNode[] = [];
  // Visit parents before their children so each multiscale field hides its helper arrays.
  for (const candidatePath of [...paths].sort()) {
    if (candidatePath === selectedNode?.path) {
      continue;
    }
    if (
      fields.some(
        (field) =>
          field.kind === 'group' && candidatePath.startsWith(`${field.path.replace(/\/$/, '')}/`),
      )
    ) {
      continue;
    }
    const node = await openNode(
      metadataResult,
      candidatePath,
      signal,
      nodeKindsByPath.get(candidatePath),
    );
    if (isFieldCandidate(node)) {
      fields.push(node);
    }
  }
  const fieldsByPath = new Map<string, ZarrNode>(fields.map((field) => [field.path, field]));
  return paths.flatMap((candidatePath) => {
    const field = fieldsByPath.get(candidatePath);
    return field ? [field] : [];
  });
}

async function openNode(
  metadataResult: MetadataReadResult,
  path: string,
  signal?: AbortSignal,
  kind?: 'array' | 'group',
): Promise<ZarrNode> {
  signal?.throwIfAborted();
  const location = root(metadataResult.store).resolve(resolveNodePath(metadataResult.store, path));
  const opener =
    metadataResult.format === 'v3' ? open.v3 : metadataResult.format === 'v2' ? open.v2 : open;
  const node = await opener(location, {
    ...(signal && { signal }),
    ...(kind && { kind }),
  });
  signal?.throwIfAborted();
  return node;
}

function resolveNodePath(store: ZarrStore, path: string): string {
  return root(store).resolve(path).path.replace(/\/+$/, '') || '/';
}

/** Recognizes candidate arrays and multiscale groups. Invalid layout declarations throw. */
function isFieldCandidate(node: ZarrNode): boolean {
  if (node.kind === 'array') {
    return true;
  }
  if (node.attrs?.multiscales === undefined) {
    return false;
  }
  const result = MultiscalesAttrsSchema.safeParse(node.attrs);
  if (!result.success || result.data.multiscales.layout.length === 0) {
    throw new Error(`Invalid multiscale layout at ${node.path}.`, {
      ...(result.success ? {} : { cause: result.error }),
    });
  }
  return true;
}
