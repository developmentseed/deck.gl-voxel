import { unitsPerMeter, worldToLngLat } from '@math.gl/web-mercator';
import type { CellGrid } from 'deck.gl-voxel';
import { CELL_TILE_SIZE } from './selection.js';
import type { CellCoverage, CellField, CellRegionReader, CellTileSelection } from './types.js';

async function readNativeCoverage(
  selection: CellTileSelection,
  readRegion: CellRegionReader,
  fields: readonly CellField[],
  selectedFields: ReadonlySet<string>,
  signal: AbortSignal,
  reusableCoverage?: CellCoverage,
): Promise<CellCoverage> {
  if (reusableCoverage) {
    return reusableCoverage;
  }
  const field = selection.field,
    width = Math.min(CELL_TILE_SIZE, field.dimensions[0] - selection.columnOffset),
    height = Math.min(CELL_TILE_SIZE, field.dimensions[1] - selection.rowOffset),
    depth = field.dimensions[2];
  const [mask, ground] = await Promise.all([
    readRegion(
      `${field.path}/${field.options.validity}`,
      [
        [0, depth],
        [selection.rowOffset, selection.rowOffset + height],
        [selection.columnOffset, selection.columnOffset + width],
      ],
      signal,
    ),
    readRegion(
      `${field.path}/${field.options.groundElevation}`,
      [
        [selection.rowOffset, selection.rowOffset + height],
        [selection.columnOffset, selection.columnOffset + width],
      ],
      signal,
    ),
  ]);
  if (!(mask.data instanceof Uint8Array) || !(ground.data instanceof Float32Array)) {
    throw new Error('Unexpected cell scalar types.');
  }
  const validity = mask.data;
  for (const owner of fields) {
    if (owner.path >= field.path || !selectedFields.has(owner.path)) {
      continue;
    }
    const ox = Math.round(
      (field.origin[0] + selection.columnOffset * field.spacing[0] - owner.origin[0]) /
        owner.spacing[0],
    );
    const oy = Math.round(
      (field.origin[1] + selection.rowOffset * field.spacing[1] - owner.origin[1]) /
        owner.spacing[1],
    );
    const oz = Math.round(
      (field.origin[2] + field.spacing[2] / 2 - owner.origin[2] - owner.spacing[2] / 2) /
        owner.spacing[2],
    );
    const x0 = Math.max(0, ox),
      y0 = Math.max(0, oy),
      z0 = Math.max(0, oz),
      x1 = Math.min(owner.dimensions[0], ox + width),
      y1 = Math.min(owner.dimensions[1], oy + height),
      z1 = Math.min(owner.dimensions[2], oz + depth);
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) {
      continue;
    }
    if (field.spacing.some((v, i) => Math.abs(v - (owner.spacing[i] ?? 0)) > 1e-10)) {
      throw new Error('Overlapping collections must share native spacing.');
    }
    const ownerValidity = await readRegion(
      `${owner.path}/${owner.options.validity}`,
      [
        [z0, z1],
        [y0, y1],
        [x0, x1],
      ],
      signal,
    );
    for (let z = z0; z < z1; z++) {
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          if (ownerValidity.data[x - x0 + (x1 - x0) * (y - y0 + (y1 - y0) * (z - z0))]) {
            validity[x - ox + width * (y - oy + height * (z - oz))] = 0;
          }
        }
      }
    }
  }
  const packedValidity = new Uint8Array(Math.ceil(validity.length / 8));
  for (let i = 0; i < validity.length; i++) {
    if (validity[i]) {
      packedValidity[i >> 3] = (packedValidity[i >> 3] ?? 0) | (1 << (i & 7));
    }
  }
  const elevationScales = Float32Array.from({ length: height }, (_, y) =>
    unitsPerMeter(
      worldToLngLat([
        field.origin[0],
        field.origin[1] + (selection.rowOffset + y + 0.5) * field.spacing[1],
      ])[1],
    ),
  );
  return { validity: packedValidity, ground: ground.data, elevationScales };
}

/**
 * Reads scalar values and native coverage for one tile without owning caches or pending requests.
 * Earlier selected fields own overlapping valid native cells before display filtering.
 * @param reusableCoverage - Immutable native coverage from the same field selection during refinement.
 * @returns A grid with native validity and ground arrays and the requested scalar overview.
 * @throws {Error} If decoded arrays have unsupported scalar types or overlapping spacing differs.
 */
export async function readCellTileGrid(
  selection: CellTileSelection,
  levelIndex: number,
  readRegion: CellRegionReader,
  fields: readonly CellField[],
  selectedFields: ReadonlySet<string>,
  signal: AbortSignal,
  reusableCoverage?: CellCoverage,
): Promise<CellGrid> {
  const field = selection.field,
    width = Math.min(CELL_TILE_SIZE, field.dimensions[0] - selection.columnOffset),
    height = Math.min(CELL_TILE_SIZE, field.dimensions[1] - selection.rowOffset),
    depth = field.dimensions[2],
    valueResolutionScale = 2 ** levelIndex;
  const [coverage, values] = await Promise.all([
    readNativeCoverage(selection, readRegion, fields, selectedFields, signal, reusableCoverage),
    readRegion(
      `${field.path}/${field.metadata.levels[levelIndex]?.path}`,
      [
        [0, depth],
        [
          selection.rowOffset / valueResolutionScale,
          Math.ceil((selection.rowOffset + height) / valueResolutionScale),
        ],
        [
          selection.columnOffset / valueResolutionScale,
          Math.ceil((selection.columnOffset + width) / valueResolutionScale),
        ],
      ],
      signal,
    ),
  ]);
  if (!(values.data instanceof Float32Array)) {
    throw new Error('Unexpected cell scalar types.');
  }
  const grid: CellGrid = {
    dimensions: [width, height, depth],
    origin: [
      field.origin[0] + selection.columnOffset * field.spacing[0],
      field.origin[1] + selection.rowOffset * field.spacing[1],
      field.origin[2],
    ],
    spacing: field.spacing,
    values: values.data,
    valueDimensions: [
      Math.ceil(width / valueResolutionScale),
      Math.ceil(height / valueResolutionScale),
      depth,
    ],
    valueResolutionScale,
    ...coverage,
    validityIsBitPacked: true,
  };
  return grid;
}
