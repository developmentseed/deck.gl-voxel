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

/**
 * Convention IDs from the {@link https://geozarr.org/conventions.html#core-conventions | GeoZarr
 * spec}.
 */
const SPATIAL_CONVENTION = '689b58e2-cf7b-45e0-9fff-9cfc0883d6b4';
const PROJ_CONVENTION = 'f17cb550-5864-4468-aeb7-f3180cfb622f';
const CRS_KEYS = ['proj:code', 'proj:epsg', 'proj:wkt2', 'proj:projjson'] as const;

/**
 * Reads spatial and CRS attributes from a node and its direct parent.
 * An array inherits attributes that it does not define itself.
 * An array's own CRS replaces the parent's CRS even if they use different representations.
 * Groups do not inherit here. Missing attributes become an empty object.
 * @param location - Store root used to find the direct parent.
 * @throws If reading the parent fails. A missing parent is allowed.
 */
export async function readGeoZarrAttributes(
  location: Location<Readable>,
  node: ZarrArray<DataType> | Group<Readable>,
  options: { signal?: AbortSignal },
): Promise<Attributes> {
  const attributes = node.attrs ?? {};

  if (node.kind === 'group' || node.path === '/') {
    return withProjectionCode(attributes);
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

  if (CRS_KEYS.some((key) => Object.hasOwn(attributes, key))) {
    for (const key of CRS_KEYS) {
      delete inherited[key];
    }
  }

  return withProjectionCode({ ...inherited, ...attributes });
}

/**
 * Converts the older numeric proj:epsg attribute to the proj:code spelling used
 * by the GeoZarr parser. An existing code takes precedence and the store's own
 * attributes remain unchanged. Invalid numeric codes are left for validation.
 */
function withProjectionCode(attributes: Attributes): Attributes {
  const epsg = attributes['proj:epsg'];

  return attributes['proj:code'] === undefined &&
    typeof epsg === 'number' &&
    Number.isSafeInteger(epsg) &&
    epsg > 0
    ? { ...attributes, 'proj:code': `EPSG:${epsg}` }
    : attributes;
}

/**
 * Checks for both spatial and CRS conventions before using the GeoZarr parser.
 * Spatial attributes locate samples. CRS attributes identify the coordinate system.
 * Either registered convention IDs or attribute names can identify these conventions.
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

function hasConvention(value: unknown, uuid: string): boolean {
  return typeof value === 'object' && value !== null && 'uuid' in value && value.uuid === uuid;
}
