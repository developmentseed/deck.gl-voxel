import {
  type AbsolutePath,
  get,
  type NumberDataType,
  open,
  root,
  slice,
  type Array as ZarrArray,
} from 'zarrita';
import { areVerticalCentersMonotonic, getVerticalScale } from '../zarr/coordinates.js';
import { readDimensionNames } from '../zarr/field-metadata.js';
import { decodeValue, readValueMetadata } from '../zarr/value-metadata.js';
import { type GridReadContext, getCoordinateDimensionIndices, readGridArray } from './read.js';
import {
  GridSampleStatus,
  type GridVerticalAxis,
  type GridVerticalCoordinates,
  type PreparedGrid,
} from './types.js';

/**
 * Reads the selected heights or depths and converts them to positive-up meters.
 * A shared axis contains one center per Z level. Column heights use the same XYZ order as grid values.
 * Plain Zarr can use explicit placement when no physical coordinate array is supplied.
 * Missing column heights stay NaN. Missing positions on a shared axis are rejected.
 * Returned coordinate arrays own their buffers and leave cached source chunks unchanged.
 * @param dimensions - Selected source sample counts in XYZ order.
 * @throws If coordinates are not numeric or do not run strictly in one direction within each column.
 */
export async function readVerticalCoordinates(
  context: GridReadContext,
  dimensions: readonly [number, number, number],
): Promise<GridVerticalCoordinates> {
  const [width, height, depth] = dimensions;
  const coordinates = context.field.coordinates.filter((coordinate) => coordinate.role === 'z');

  if (coordinates.length > 1) {
    throw new Error('Select one physical vertical coordinate.');
  }

  const coordinate = coordinates[0];

  if (!coordinate) {
    const placement = context.options.placement;

    if (!placement) {
      throw new Error('A GeoZarr grid requires physical height or depth coordinates.');
    }

    const spacing = placement.spacing[2] * context.step[2];
    const firstCenter =
      placement.origin[2] + (context.options.region.start[2] + 0.5) * placement.spacing[2];
    const regular = { origin: firstCenter - spacing / 2, spacing, count: depth };
    validateGridVerticalAxis(regular);
    const result: GridVerticalCoordinates = {
      layout: 'axis',
      regular,
      centers: Float64Array.from(
        { length: depth },
        (_, z) =>
          placement.origin[2] +
          (context.options.region.start[2] + z * context.step[2] + 0.5) * placement.spacing[2],
      ),
    };

    if (!result.centers.every(Number.isFinite)) {
      throw new Error('Vertical placement produces non-finite meter coordinates.');
    }

    return result;
  }

  const array = coordinate.array;

  if (!array.is('number')) {
    throw new Error('Physical coordinates must contain numeric values.');
  }

  const fieldDimensionIndices = getCoordinateDimensionIndices(context.field, array);
  const hasColumnHeights = fieldDimensionIndices.some((index) =>
    ['x', 'y'].includes(context.field.dimensions[index]?.role ?? ''),
  );

  if (coordinate.boundsPath && array.shape.length !== 1) {
    throw new Error('Vertical interval bounds currently require a one-dimensional coordinate.');
  }

  const readCoordinate = await readGridArray(array, fieldDimensionIndices, context);
  const scale = getVerticalScale(coordinate);
  const columnCount = hasColumnHeights ? width * height : 1;
  const centers = new Float64Array(columnCount * depth);

  for (let z = 0; z < depth; z++) {
    for (let index = 0; index < columnCount; index++) {
      const value = readCoordinate(index % width, Math.floor(index / width), z) * scale;
      centers[z * columnCount + index] = Number.isFinite(value) ? value : Number.NaN;
    }
  }

  if (!areVerticalCentersMonotonic(centers, columnCount, hasColumnHeights)) {
    throw new Error(
      'Physical vertical centers must be finite and strictly monotonic within each column.',
    );
  }

  if (!coordinate.boundsPath) {
    return { layout: hasColumnHeights ? 'columns' : 'axis', centers };
  }

  const bounds = await readVerticalBounds(array, coordinate.boundsPath, centers, scale, context);

  return { layout: 'axis', centers, bounds };
}

/**
 * Reads the two cell endpoints attached to each selected Z coordinate.
 * Bounds inherit coordinate units and direction. Their packing attributes are read separately.
 * Returned endpoint pairs use positive-up meters and retain the stored endpoint order.
 * @throws If dimensions or inherited attributes disagree or intervals overlap.
 */
async function readVerticalBounds(
  array: ZarrArray<NumberDataType>,
  boundsPath: AbsolutePath,
  centers: Float64Array,
  scale: number,
  context: GridReadContext,
): Promise<Float64Array> {
  const boundsArray = await open(root(array.store).resolve(boundsPath), {
    kind: 'array',
    signal: context.signal,
  });

  if (
    !boundsArray.is('number') ||
    boundsArray.shape.length !== 2 ||
    boundsArray.shape[0] !== array.shape[0] ||
    boundsArray.shape[1] !== 2
  ) {
    throw new Error(
      'Vertical bounds must match the coordinate and have two endpoints in the same units.',
    );
  }

  const coordinateName = readDimensionNames(array)[0];
  const boundsName = readDimensionNames(boundsArray)[0];

  if (coordinateName != null && boundsName != null && coordinateName !== boundsName) {
    throw new Error('Vertical bounds must use the coordinate dimension followed by its endpoints.');
  }

  for (const name of ['units', 'positive', 'axis', 'standard_name']) {
    const declared = boundsArray.attrs[name];

    if (declared !== undefined && declared !== array.attrs[name]) {
      throw new Error(`Vertical boundary attribute ${name} must match its coordinate.`);
    }
  }

  const metadata = readValueMetadata(boundsArray);
  const raw = await get(
    context.options.cache.wrapArray(boundsArray, { priority: context.options.priority ?? 0 }),
    [slice(context.options.region.start[2], context.options.region.end[2], context.step[2]), null],
    { signal: context.signal },
  );

  context.signal.throwIfAborted();
  const bounds = new Float64Array(centers.length * 2);

  for (let z = 0; z < centers.length; z++) {
    for (let vertex = 0; vertex < 2; vertex++) {
      const offset = z * (raw.stride[0] ?? 0) + vertex * (raw.stride[1] ?? 0);
      bounds[z * 2 + vertex] = decodeValue(raw.data[offset] ?? Number.NaN, metadata) * scale;
    }

    const low = Math.min(bounds[z * 2] ?? Number.NaN, bounds[z * 2 + 1] ?? Number.NaN);
    const high = Math.max(bounds[z * 2] ?? Number.NaN, bounds[z * 2 + 1] ?? Number.NaN);
    const center = centers[z] ?? Number.NaN;

    if (
      !Number.isFinite(low) ||
      !Number.isFinite(high) ||
      low >= high ||
      center < low ||
      center > high
    ) {
      throw new Error('Vertical interval endpoints must be finite and contain their center.');
    }

    if (z > 0) {
      const previousLow = Math.min(bounds[z * 2 - 2] ?? 0, bounds[z * 2 - 1] ?? 0);
      const previousHigh = Math.max(bounds[z * 2 - 2] ?? 0, bounds[z * 2 - 1] ?? 0);

      if (low < previousHigh && high > previousLow) {
        throw new Error('Vertical intervals must not overlap.');
      }
    }
  }

  return bounds;
}

type VerticalGridSamples = Pick<PreparedGrid, 'values' | 'readiness' | 'vertical'>;

/**
 * Samples each physical column onto the requested regular Z cells.
 * Point samples interpolate between adjacent source levels. Declared intervals use containment.
 * Source and target heights may increase or decrease. Values outside source support remain missing.
 * A missing endpoint stays missing even while another endpoint is unread.
 * @param columnCount - Number of XY samples in one source or output plane.
 * @param sourceDepth - Selected source Z count before resampling.
 * @param targetCoordinates - Centers already created for targetAxis in positive-up meters.
 * @returns New values and readiness buffers with the supplied target coordinates.
 */
export function resampleVerticalSamples(
  source: VerticalGridSamples,
  columnCount: number,
  sourceDepth: number,
  targetAxis: GridVerticalAxis,
  targetCoordinates: GridVerticalCoordinates,
): VerticalGridSamples {
  const values = new Float32Array(columnCount * targetAxis.count).fill(Number.NaN);
  const readiness = new Uint8Array(values.length);
  const centers = targetCoordinates.centers;
  const heightAt = (column: number, z: number): number =>
    source.vertical.centers[source.vertical.layout === 'axis' ? z : column + z * columnCount] ??
    Number.NaN;
  const writeSample = (
    column: number,
    outputLevel: number,
    firstLevel: number,
    secondLevel = firstLevel,
    weight = 0,
  ): void => {
    const firstOffset = column + firstLevel * columnCount;
    const secondOffset = column + secondLevel * columnCount;
    const targetIndex = column + outputLevel * columnCount;
    const firstStatus = source.readiness[firstOffset];
    const secondStatus = source.readiness[secondOffset];

    // (Gjore): If either value is missing the result is missing even if the other value has not loaded.
    if (firstStatus === GridSampleStatus.Missing || secondStatus === GridSampleStatus.Missing) {
      readiness[targetIndex] = GridSampleStatus.Missing;
      return;
    }

    if (firstStatus === GridSampleStatus.Unread || secondStatus === GridSampleStatus.Unread) {
      readiness[targetIndex] = GridSampleStatus.Unread;
      return;
    }

    if (firstStatus !== GridSampleStatus.Valid || secondStatus !== GridSampleStatus.Valid) {
      readiness[targetIndex] = GridSampleStatus.Missing;
      return;
    }

    const value = Math.fround(
      (source.values[firstOffset] ?? Number.NaN) * (1 - weight) +
        (source.values[secondOffset] ?? Number.NaN) * weight,
    );
    values[targetIndex] = Number.isFinite(value) ? value : Number.NaN;
    readiness[targetIndex] = Number.isFinite(value)
      ? GridSampleStatus.Valid
      : GridSampleStatus.Missing;
  };

  for (let column = 0; column < columnCount; column++) {
    let firstValidLevel = 0;
    let lastValidLevel = sourceDepth - 1;

    while (firstValidLevel < sourceDepth && !Number.isFinite(heightAt(column, firstValidLevel))) {
      firstValidLevel++;
    }

    while (
      lastValidLevel >= firstValidLevel &&
      !Number.isFinite(heightAt(column, lastValidLevel))
    ) {
      lastValidLevel--;
    }

    const sourceAscending = heightAt(column, firstValidLevel) <= heightAt(column, lastValidLevel);
    const outputAscending = targetAxis.spacing > 0;

    // (Gjore): Follow the output height order so we do not restart the search for every cell.
    const levelStep = sourceAscending === outputAscending ? 1 : -1;
    let previousLevel = levelStep === 1 ? firstValidLevel : lastValidLevel;
    let nextLevel = previousLevel;

    for (let outputLevel = 0; outputLevel < targetAxis.count; outputLevel++) {
      const targetHeight = centers[outputLevel] ?? Number.NaN;
      const outputIndex = column + outputLevel * columnCount;
      readiness[outputIndex] = GridSampleStatus.Missing;

      if (firstValidLevel > lastValidLevel) {
        continue;
      }

      if (source.vertical.bounds) {
        while (previousLevel >= firstValidLevel && previousLevel <= lastValidLevel) {
          const firstEdge = source.vertical.bounds[previousLevel * 2] ?? Number.NaN;
          const secondEdge = source.vertical.bounds[previousLevel * 2 + 1] ?? Number.NaN;
          const low = Math.min(firstEdge, secondEdge);
          const high = Math.max(firstEdge, secondEdge);

          // (Gjore): Leave out the upper edge so a boundary point belongs to only one cell.
          if (compareHeights(targetHeight, low) >= 0 && compareHeights(targetHeight, high) < 0) {
            writeSample(column, outputLevel, previousLevel);
            break;
          }

          if (
            targetAxis.spacing > 0
              ? compareHeights(targetHeight, low) < 0
              : compareHeights(targetHeight, high) >= 0
          ) {
            break;
          }

          previousLevel += levelStep;
        }

        continue;
      }

      while (
        nextLevel >= firstValidLevel &&
        nextLevel <= lastValidLevel &&
        (targetAxis.spacing > 0
          ? compareHeights(heightAt(column, nextLevel), targetHeight) < 0
          : compareHeights(heightAt(column, nextLevel), targetHeight) > 0)
      ) {
        previousLevel = nextLevel;
        nextLevel += levelStep;

        while (
          nextLevel >= firstValidLevel &&
          nextLevel <= lastValidLevel &&
          !Number.isFinite(heightAt(column, nextLevel))
        ) {
          nextLevel += levelStep;
        }
      }

      if (nextLevel < firstValidLevel || nextLevel > lastValidLevel) {
        continue;
      }

      const previousHeight = heightAt(column, previousLevel);
      const nextHeight = heightAt(column, nextLevel);

      if (compareHeights(targetHeight, previousHeight) === 0) {
        writeSample(column, outputLevel, previousLevel);
      } else if (compareHeights(targetHeight, nextHeight) === 0) {
        writeSample(column, outputLevel, nextLevel);
      } else if (previousLevel !== nextLevel && Math.abs(nextLevel - previousLevel) === 1) {
        // (Gjore): Do not fill a gap where a height is missing even if heights on both sides are known.
        const weight = (targetHeight - previousHeight) / (nextHeight - previousHeight);
        writeSample(column, outputLevel, previousLevel, nextLevel, weight);
      }
    }
  }

  return { values, readiness, vertical: targetCoordinates };
}

/**
 * Compares finite meter positions while allowing eight double-precision rounding units.
 * Unit conversion and target center arithmetic can round the same physical position differently.
 * @returns -1 below or 0 within rounding tolerance or 1 above the second position.
 */
function compareHeights(first: number, second: number): number {
  const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(first), Math.abs(second));

  return Math.abs(first - second) <= tolerance ? 0 : Math.sign(first - second);
}

/**
 * Creates owned center and edge buffers for a validated regular axis in positive-up meters.
 * Each bounds pair stores a cell's starting edge followed by its ending edge in axis order.
 * The caller checks allocation limits and validates the axis before calling this function.
 */
export function createRegularVerticalCoordinates(
  target: GridVerticalAxis,
): GridVerticalCoordinates {
  const centers = new Float64Array(target.count);
  const bounds = new Float64Array(target.count * 2);

  for (let level = 0; level < target.count; level++) {
    centers[level] = target.origin + (level + 0.5) * target.spacing;
    bounds[level * 2] = target.origin + level * target.spacing;
    bounds[level * 2 + 1] = target.origin + (level + 1) * target.spacing;
  }

  return {
    layout: 'axis',
    regular: { ...target },
    centers,
    bounds,
  };
}

/**
 * Validates a regular physical axis before coordinate buffers are allocated.
 * Finite spacing alone is insufficient when a large origin rounds neighboring positions together.
 * @throws If the count or meter bounds are invalid or float64 arithmetic collapses edges or centers.
 */
export function validateGridVerticalAxis(axis: GridVerticalAxis): void {
  const end = axis.origin + axis.count * axis.spacing;

  if (
    !Number.isSafeInteger(axis.count) ||
    axis.count < 1 ||
    !Number.isFinite(axis.origin) ||
    !Number.isFinite(axis.spacing) ||
    axis.spacing === 0 ||
    !Number.isFinite(end)
  ) {
    throw new Error(
      'Regular vertical cells require finite meter bounds and a positive integer count.',
    );
  }

  const firstCenter = axis.origin + axis.spacing / 2;
  const lastCenter = axis.origin + (axis.count - 0.5) * axis.spacing;
  const firstCellEnd = axis.origin + axis.spacing;
  const lastCellStart = end - axis.spacing;
  const secondCenter = axis.origin + 1.5 * axis.spacing;
  const beforeLastCenter = axis.origin + (axis.count - 1.5) * axis.spacing;

  const edgesCollapsed = firstCellEnd === axis.origin || lastCellStart === end;
  const firstCenterOnEdge = firstCenter === axis.origin || firstCenter === firstCellEnd;
  const centersCollapsed =
    axis.count > 1 && (firstCenter === secondCenter || lastCenter === beforeLastCenter);

  if (edgesCollapsed || firstCenterOnEdge || centersCollapsed) {
    throw new Error('Vertical cell edges and centers must remain distinct at float64 precision.');
  }
}

/**
 * Finds regular cell geometry without changing native heights.
 * Native intervals must have equal sizes and meet at their edges.
 * A single center without bounds does not define a cell size.
 */
export function getRegularVerticalAxis(
  vertical: GridVerticalCoordinates,
): GridVerticalAxis | undefined {
  if (vertical.regular) {
    return vertical.regular;
  }

  if (vertical.layout !== 'axis') {
    return undefined;
  }

  const count = vertical.centers.length;
  const first = vertical.centers[0];
  const second = vertical.centers[1];
  const low = vertical.bounds?.[0];
  const high = vertical.bounds?.[1];
  const spacing =
    low !== undefined && high !== undefined
      ? high - low
      : second !== undefined && first !== undefined
        ? second - first
        : Number.NaN;
  const origin = low ?? (first === undefined ? Number.NaN : first - spacing / 2);
  const tolerance = Math.abs(spacing) * 1e-5;

  if (
    !Number.isFinite(origin) ||
    !Number.isFinite(spacing) ||
    spacing === 0 ||
    !vertical.centers.every(
      (center, index) => Math.abs(center - origin - (index + 0.5) * spacing) <= tolerance,
    )
  ) {
    return undefined;
  }

  if (
    vertical.bounds &&
    !vertical.bounds.every(
      (edge, index) => Math.abs(edge - origin - Math.ceil(index / 2) * spacing) <= tolerance,
    )
  ) {
    return undefined;
  }

  return { origin, spacing, count };
}
