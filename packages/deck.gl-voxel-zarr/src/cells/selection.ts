import type { Viewport } from '@deck.gl/core';
import { Matrix4 } from '@math.gl/core';
import { unitsPerMeter, worldToLngLat } from '@math.gl/web-mercator';
import { displayElevation, type Vector3 } from 'deck.gl-voxel';
import type { CellField, CellTileSelection } from './types.js';

/** Width and height of a cell tile measured on its native XY grid. */
export const CELL_TILE_SIZE = 128;

/**
 * Picks a stored XY level with hysteresis at resolution boundaries.
 * @param pixelSize - Projected native-cell edge length in screen pixels.
 * @param levelCount - Number of stored levels ordered from finest to coarsest.
 * @returns Stored level index, with zero selecting the finest resolution.
 */
export function selectOverviewLevelIndex(
  pixelSize: number,
  levelCount: number,
  previousLevelIndex?: number,
): number {
  const targetLevelIndex = Math.max(
    0,
    Math.min(levelCount - 1, Math.floor(Math.log2(2 / Math.max(pixelSize, 1e-8)))),
  );
  if (
    previousLevelIndex !== undefined &&
    previousLevelIndex >= 0 &&
    previousLevelIndex < levelCount
  ) {
    const previousCellPixelSize = pixelSize * 2 ** previousLevelIndex;
    if (previousCellPixelSize >= 1.25 && previousCellPixelSize <= 3) {
      return previousLevelIndex;
    }
  }
  return targetLevelIndex;
}

/**
 * Selects visible native tiles and scalar levels without changing reader state.
 * @param previousLevelIndices - Previous stored levels used for hysteresis at resolution boundaries.
 * @returns Visible tile requests ordered by field and native XY position.
 */
export function selectCellTiles(
  availableFields: readonly CellField[],
  fields: ReadonlySet<string>,
  viewport: Viewport,
  exaggeration: number,
  previousLevelIndices: ReadonlyMap<string, number>,
): Map<string, CellTileSelection> {
  const next = new Map<string, CellTileSelection>();
  for (const field of availableFields) {
    if (!fields.has(field.path)) {
      continue;
    }
    for (let rowOffset = 0; rowOffset < field.dimensions[1]; rowOffset += CELL_TILE_SIZE) {
      for (
        let columnOffset = 0;
        columnOffset < field.dimensions[0];
        columnOffset += CELL_TILE_SIZE
      ) {
        const id = `${field.path}/${columnOffset},${rowOffset}`;
        const bounds = getCellTileBounds(field, columnOffset, rowOffset, exaggeration);
        if (!inView(bounds, viewport)) {
          continue;
        }
        const cx = (bounds[0] + bounds[3]) / 2,
          cy = (bounds[1] + bounds[4]) / 2,
          cz = (bounds[2] + bounds[5]) / 2;
        const matrix = new Matrix4(viewport.viewProjectionMatrix);
        const center: Vector3 = [cx, cy, cz];
        const projectedCenter = matrix.transformAsPoint(center);
        let cellPixelSize = projectedCellSize(matrix, center, field.spacing, viewport);
        for (const fx of [0, 0.5, 1]) {
          for (const fy of [0, 0.5, 1]) {
            const point: Vector3 = [
              bounds[0] + (bounds[3] - bounds[0]) * fx,
              bounds[1] + (bounds[4] - bounds[1]) * fy,
              bounds[5],
            ];
            const clip = matrix.transform([...point, 1]);
            if ((clip[3] ?? 0) <= 0) {
              continue;
            }
            cellPixelSize = Math.max(
              cellPixelSize,
              projectedCellSize(matrix, point, field.spacing, viewport),
            );
          }
        }
        const levelIndex = selectOverviewLevelIndex(
          cellPixelSize,
          field.metadata.levels.length,
          previousLevelIndices.get(id),
        );
        const priority = (projectedCenter[0] ?? 0) ** 2 + (projectedCenter[1] ?? 0) ** 2;
        next.set(id, { id, field, columnOffset, rowOffset, levelIndex, priority });
      }
    }
  }
  return next;
}

/** Bounds use common-space XY and exaggerated common-space Z for the current camera. */
export function getCellTileBounds(
  field: CellField,
  columnOffset: number,
  rowOffset: number,
  exaggeration: number,
): [number, number, number, number, number, number] {
  const { origin, spacing } = field;
  const scale = unitsPerMeter(worldToLngLat([origin[0], origin[1] + rowOffset * spacing[1]])[1]);
  const z0 = Math.min(origin[2], origin[2] + field.dimensions[2] * spacing[2]),
    z1 = Math.max(origin[2], origin[2] + field.dimensions[2] * spacing[2]);
  return [
    origin[0] + columnOffset * spacing[0],
    origin[1] + Math.min(rowOffset + CELL_TILE_SIZE, field.dimensions[1]) * spacing[1],
    displayElevation(z0, field.groundRange[1], exaggeration) * scale,
    origin[0] + Math.min(columnOffset + CELL_TILE_SIZE, field.dimensions[0]) * spacing[0],
    origin[1] + rowOffset * spacing[1],
    displayElevation(z1, field.groundRange[0], exaggeration) * scale,
  ];
}

/** Uses the larger projected horizontal cell edge so camera bearing does not hide needed detail. */
function projectedCellSize(
  matrix: Matrix4,
  point: Vector3,
  spacing: Vector3,
  viewport: Viewport,
): number {
  const screen = matrix.transformAsPoint(point);
  return Math.max(
    ...[
      [point[0] + spacing[0], point[1], point[2]],
      [point[0], point[1] + spacing[1], point[2]],
    ].map((adjacent) => {
      const projected = matrix.transformAsPoint(adjacent);
      return Math.hypot(
        (((screen[0] ?? 0) - (projected[0] ?? 0)) * viewport.width) / 2,
        (((screen[1] ?? 0) - (projected[1] ?? 0)) * viewport.height) / 2,
      );
    }),
  );
}

function inView(bounds: readonly number[], viewport: Viewport): boolean {
  const matrix = new Matrix4(viewport.viewProjectionMatrix),
    points: number[][] = [];
  for (const x of [bounds[0] ?? 0, bounds[3] ?? 0]) {
    for (const y of [bounds[1] ?? 0, bounds[4] ?? 0]) {
      for (const z of [bounds[2] ?? 0, bounds[5] ?? 0]) {
        points.push(Array.from(matrix.transform([x, y, z, 1])));
      }
    }
  }
  for (const axis of [0, 1, 2]) {
    for (const sign of [-1, 1]) {
      if (points.every((clipPoint) => (clipPoint[3] ?? 0) - sign * (clipPoint[axis] ?? 0) < 0)) {
        return false;
      }
    }
  }
  return true;
}
