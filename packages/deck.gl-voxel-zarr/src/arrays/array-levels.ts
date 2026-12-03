import { MultiscalesAttrsSchema } from '@developmentseed/geozarr';
import { NotFoundError, open, root } from 'zarrita';
import {
  type FieldMetadata,
  type FieldMetadataOptions,
  readFieldMetadata,
} from './array-interpretation.js';

/**
 * Opens the declared resolutions of one field using the same coordinate overrides.
 * Each resolution can be an array or a group containing the same variable name.
 * Reads only resolutions declared in metadata rather than guessing from directory names.
 */
export async function readFieldLevels(
  field: FieldMetadata,
  options: FieldMetadataOptions,
): Promise<readonly FieldMetadata[]> {
  // An explicitly selected level stays pinned. A root array has no enclosing
  // group in which to declare sibling resolution assets.
  if (options.levelPath !== undefined || field.array.path === '/') {
    return [field];
  }

  const request = options.signal ? { signal: options.signal } : {};
  const location = root(field.array.store);
  const declared = field.geoZarr?.levels;
  let levels: readonly FieldMetadata[];

  if (declared && declared.length > 1 && field.level) {
    // The selected array path ends with its declared relative asset path.
    // Removing that suffix gets the group that owns the multiscale declaration.
    const groupPath = field.array.path.slice(0, -field.level.path.length) || '/';
    const group = await open(location.resolve(groupPath), { kind: 'group', ...request });

    levels = await Promise.all(
      declared.map((level) =>
        level.path === field.level?.path
          ? field
          : readFieldMetadata(group, { ...options, levelPath: level.path }),
      ),
    );
  } else {
    const separator = field.array.path.lastIndexOf('/');
    const parent = await open(location.resolve(field.array.path.slice(0, separator) || '/'), {
      kind: 'group',
      ...request,
    }).catch((error: unknown) => {
      if (error instanceof NotFoundError) {
        return undefined;
      }

      throw error;
    });

    if (!parent || parent.attrs.multiscales === undefined) {
      return [field];
    }

    // Some stores put each resolution in a group containing several variables.
    // Open the same variable name in each group and read its own map placement.
    const { multiscales } = MultiscalesAttrsSchema.parse(parent.attrs);
    const name = field.array.path.slice(separator + 1);

    levels = await Promise.all(
      multiscales.layout.map(async ({ asset }) => {
        const path = parent.resolve(asset === '.' ? name : `${asset}/${name}`);

        if (path.path === field.array.path) {
          return field;
        }

        const array = await open(path, { kind: 'array', ...request });

        return readFieldMetadata(array, options);
      }),
    );
  }

  // Reuse the same time and height selections at every resolution. Their array
  // dimensions must have the same order and sizes. Only X/Y sizes may change.
  // Read each level's map transform instead of guessing how much smaller it is.
  for (const level of levels) {
    if (
      level.geoZarr?.crs.code !== field.geoZarr?.crs.code ||
      level.dimensions.length !== field.dimensions.length ||
      level.dimensions.some((dimension, index) => {
        const base = field.dimensions[index];

        return (
          dimension.role !== base?.role ||
          dimension.name !== base?.name ||
          (dimension.role !== 'x' && dimension.role !== 'y' && dimension.size !== base?.size)
        );
      })
    ) {
      throw new Error('Resolution levels must share their CRS and non-spatial dimensions.');
    }
  }

  return [...levels].sort((left, right) => {
    const size = (level: FieldMetadata): number => {
      const affine = level.level?.affine;

      // The transform stores column and row sizes in slots 0/1 and 3/4.
      // This formula gives the area of one cell even when the grid is rotated.
      // Sort smaller cells first because they contain more detail.
      return affine ? Math.abs(affine[0] * affine[4] - affine[1] * affine[3]) : 0;
    };

    return size(left) - size(right);
  });
}
