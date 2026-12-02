import { MultiscalesAttrsSchema } from '@developmentseed/geozarr';
import {
  type DataType,
  type Group,
  NotFoundError,
  open,
  root,
  type Array as ZarrArray,
} from 'zarrita';
import { type MetadataReadResult, readStoreMetadata } from '../storage/store-metadata.js';
import type { ZarrStore } from '../storage/store-types.js';

/** An array or group opened by Zarrita before we interpret its coordinates. */
export type ZarrNode = ZarrArray<DataType, ZarrStore> | Group<ZarrStore>;

/**
 * Lists arrays and multiscale groups without reading data chunks.
 * Here a field means one selectable array or multiscale group.
 * Uses Zarrita contents or a backend path listing. Keeps
 * listing order and removes duplicate paths.
 * A multiscale group is listed once without its levels and helper arrays.
 * Other arrays are included even if they hold coordinates rather than renderable values.
 * An explicit array or multiscale path opens only that node.
 * @param options.path - Array or group path relative to the store root.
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
 * Opens an array or multiscale group at a known path without listing the store.
 * Omit field to select the only candidate. Multiple candidates require an explicit path.
 * The returned node keeps its store for later reads. The opening signal is not kept.
 * @param options.field - Path relative to the store root. Use '.' for the root itself.
 * @throws If the selection is missing or ambiguous or points to an ordinary group.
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

/** Lists selectable arrays and multiscale groups using metadata already read. */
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
      // A listed prefix can contain arrays even if it has no group metadata.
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
  // Visit groups first so their resolution levels and helper arrays are not listed again.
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

/** Accepts arrays and multiscale groups. Invalid multiscale declarations throw. */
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
