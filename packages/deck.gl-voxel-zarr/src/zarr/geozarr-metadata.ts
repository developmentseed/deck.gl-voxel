import {
  type Attributes,
  type DataType,
  type Group,
  type Location,
  NotFoundError,
  open,
  type Readable,
  type Array as ZarrArray,
} from 'zarrita';

export type { GeoZarrMetadata, MultiscaleLevel } from '@developmentseed/geozarr';
export { parseGeoZarrMetadata } from '@developmentseed/geozarr';

/** Convention IDs from the {@link https://geozarr.org/conventions.html#core-conventions | GeoZarr spec}. */
const SPATIAL_CONVENTION = '689b58e2-cf7b-45e0-9fff-9cfc0883d6b4';
const PROJ_CONVENTION = 'f17cb550-5864-4468-aeb7-f3180cfb622f';
const CRS_KEYS = ['proj:code', 'proj:wkt2', 'proj:projjson'] as const;

/**
 * Reads the selected array or group's map metadata.
 * Use missing map attributes from an array's direct parent. The parent's resolution levels
 * apply when the group itself is selected.
 *
 * @param location - Zarr store root.
 * @param node - Selected array or group.
 * @param options - Cancellation for the parent metadata lookup.
 * @returns The combined attributes used to recognize and open a GeoZarr field.
 * @throws {Error} If a request for the parent fails. An absent parent is allowed.
 */
export async function readGeoZarrAttributes(
  location: Location<Readable>,
  node: ZarrArray<DataType> | Group<Readable>,
  options: { signal?: AbortSignal },
): Promise<Attributes> {
  if (node.kind === 'group' || node.path === '/') {
    return node.attrs;
  }

  const parentPath = node.path.slice(0, node.path.lastIndexOf('/')) || '/';
  const parent = await open(location.resolve(parentPath), { ...options, kind: 'group' }).catch(
    (error: unknown) => {
      if (!(error instanceof NotFoundError)) {
        throw error;
      }

      return undefined;
    },
  );
  const inherited = Object.fromEntries(
    Object.entries(parent?.attrs ?? {}).filter(
      ([key]) => key.startsWith('spatial:') || key.startsWith('proj:'),
    ),
  );

  if (CRS_KEYS.some((key) => Object.hasOwn(node.attrs, key))) {
    for (const key of CRS_KEYS) {
      delete inherited[key];
    }
  }

  return { ...inherited, ...node.attrs };
}

/**
 * Looks for both sets of GeoZarr metadata. The spatial fields say where the grid starts
 * and how its cells are spaced. The projection fields say what its coordinates mean,
 * for example longitude and latitude in degrees with EPSG:4326. Each set can be recognized
 * by its registered UUID or its attribute names.
 *
 * @param attrs - Attributes from the field being opened.
 * @returns Whether to validate this field as GeoZarr.
 */
export function hasGeoZarrMetadata(attrs: Attributes): boolean {
  const conventions = attrs.zarr_conventions;
  const registrations: readonly unknown[] = Array.isArray(conventions) ? conventions : [];
  const hasSpatial = Object.keys(attrs).some((key) => key.startsWith('spatial:'));
  const hasProjection = CRS_KEYS.some((key) => Object.hasOwn(attrs, key));

  return (
    (hasSpatial || registrations.some((value) => hasConvention(value, SPATIAL_CONVENTION))) &&
    (hasProjection || registrations.some((value) => hasConvention(value, PROJ_CONVENTION)))
  );
}

/**
 * Checks whether a metadata entry names the convention by its registered UUID.
 * @param value - Entry in the Zarr conventions array.
 * @param uuid - Expected registration identifier.
 * @returns Whether the entry registers the convention.
 */
function hasConvention(value: unknown, uuid: string): boolean {
  return typeof value === 'object' && value !== null && 'uuid' in value && value.uuid === uuid;
}
