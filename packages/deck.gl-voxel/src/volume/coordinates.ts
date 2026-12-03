import type { LayerProps, Viewport } from '@deck.gl/core';
import { Matrix4 } from '@math.gl/core';
import type { NormalizedClipBounds, Vector3, VoxelGeometry } from '../types.js';
import { VOLUME_DEFAULTS } from './defaults.js';
import type { VoxelData } from './types.js';

/**
 * Multiplies cell counts by spacing to get the full grid size along each axis.
 *
 * @param volume - Grid with optional signed spacing.
 * @returns X, Y and Z distances in layer units, with the sign preserved for flipped axes.
 */
export function getExtent(volume: Pick<VoxelData, 'dimensions' | 'spacing'>): Vector3 {
  const spacing = volume.spacing ?? [1, 1, 1];

  return [
    volume.dimensions[0] * spacing[0],
    volume.dimensions[1] * spacing[1],
    volume.dimensions[2] * spacing[2],
  ];
}

/**
 * Converts positions inside the grid to the same 3D coordinates other deck.gl layers use.
 * The shader expresses each position as a fraction of the grid along X, Y and Z.
 * For example, if X starts at 100 m and spans 20 m, X = 0 means 100 m, X = 0.5
 * means 110 m and X = 1 means 120 m before any display or map transforms.
 * For meter offsets on a map, use the scale at coordinateOrigin for the whole grid.
 *
 * @param props - Grid origin, cell spacing and any placement or display transform.
 * @param viewport - Active view, used to project the map anchor and measure its scale.
 * @returns A matrix that maps the grid box into the same space as other deck.gl layers.
 * @throws {Error} If the coordinate system is unsupported.
 * @see https://deck.gl/docs/developer-guide/coordinate-systems#common-space
 */
export function getVoxelVolumeToCommon(
  props: Pick<LayerProps, 'coordinateSystem' | 'coordinateOrigin' | 'modelMatrix'> & {
    volume: VoxelGeometry;
  },
  viewport: Viewport,
): Matrix4 {
  if (viewport.resolution !== undefined) {
    throw new Error('VoxelLayer does not support GlobeView.');
  }

  const matrix = new Matrix4();
  const coordinateOrigin = props.coordinateOrigin ?? [0, 0, 0];
  const coordinateSystem = props.coordinateSystem ?? VOLUME_DEFAULTS.coordinateSystem;

  if (coordinateSystem === 'meter-offsets') {
    if (!viewport.isGeospatial) {
      throw new Error('Meter-offset coordinates require a geospatial viewport.');
    }

    const anchor = viewport.projectPosition(coordinateOrigin);
    const distanceScales = viewport.getDistanceScales(coordinateOrigin);

    matrix.translate(anchor).scale(distanceScales.unitsPerMeter);
  } else if (
    coordinateSystem === 'cartesian' ||
    (!viewport.isGeospatial && coordinateSystem === 'default')
  ) {
    if (viewport.isGeospatial) {
      matrix.translate(coordinateOrigin);
    }
  } else {
    throw new Error('VoxelLayer supports cartesian and meter-offsets coordinates.');
  }

  if (props.modelMatrix) {
    matrix.multiplyRight(props.modelMatrix);
  }

  matrix.translate(props.volume.origin ?? [0, 0, 0]).scale(getExtent(props.volume));

  return matrix;
}

/**
 * Maps full-grid slice fractions onto a smaller horizontal rendering region.
 * Both grids must cover the same physical Z interval. Their map height scales may differ.
 * Coordinates use the same space before display transforms. Both geometries
 * must have finite origins and nonzero spacing. Prepared renderer grids already
 * satisfy that contract. Fractions outside the cropped XY region clamp to its edges.
 */
export function getVolumeRegionClipBounds(
  bounds: NormalizedClipBounds,
  full: VoxelGeometry,
  region: VoxelGeometry,
): NormalizedClipBounds {
  const result: [number, number, number, number, number, number] = [...bounds];

  // Resolve each full-grid fraction to an absolute XY coordinate and then to
  // the cropped grid's fraction. Leave Z unchanged because both grids represent
  // the same physical Z interval even when their map height scales differ.
  for (const axis of [0, 1] as const) {
    const origin = region.origin?.[axis] ?? 0;
    const span = (region.spacing?.[axis] ?? 1) * region.dimensions[axis];
    const fullOrigin = full.origin?.[axis] ?? 0;
    const fullSpan = (full.spacing?.[axis] ?? 1) * full.dimensions[axis];

    for (const side of [0, 1] as const) {
      const index = axis + side * 3;

      result[index] = Math.max(
        0,
        Math.min(1, (fullOrigin + (bounds[index] ?? side) * fullSpan - origin) / span),
      );
    }
  }

  return result;
}
