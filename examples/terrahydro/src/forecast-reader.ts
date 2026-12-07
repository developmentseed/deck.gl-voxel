import {
  GridReader,
  type GridReadOptions,
  openZarrGridReader,
  type PreparedGrid,
  type ZarrGridReaderOptions,
} from 'deck.gl-voxel-zarr';

/**
 * Opens the configured forecast arrays without changing their chunks or cached source values.
 * The example owns the returned reader and must dispose it when replacing the source.
 * Only prepared display rows are reversed to meet the current renderer's north-up contract.
 */
export async function openForecastReader(
  url: string,
  options: ZarrGridReaderOptions,
): Promise<GridReader> {
  const source = await openZarrGridReader(url, {
    ...options,
    fetch: options.fetch ?? fetchForecast,
  });

  try {
    return new ForecastReader(source.field, source.dimensions, source.frameCount, source.options);
  } finally {
    source.dispose();
  }
}

/** Keeps native row indices for camera planning and chunk diagnostics, then orients display samples. */
class ForecastReader extends GridReader {
  override async read(frameIndex: number, options: GridReadOptions = {}): Promise<PreparedGrid> {
    const grid = await super.read(frameIndex, {
      ...options,
      ...(options.onProgress && {
        onProgress: (snapshot) => options.onProgress?.(orientForecastGrid(snapshot)),
      }),
    });

    return orientForecastGrid(grid);
  }

  /** Fixed-region reads need north-up display bounds before their first data arrives. */
  override async describe(
    ...args: Parameters<GridReader['describe']>
  ): ReturnType<GridReader['describe']> {
    const description = await super.describe(...args);

    return this.options.adaptive
      ? description
      : { ...description, horizontal: northUpPlacement(description) };
  }
}

/** Maps sample centers to their original locations after reversing latitude rows. */
function northUpPlacement(
  grid: Pick<PreparedGrid, 'dimensions' | 'horizontal'>,
): PreparedGrid['horizontal'] {
  const [
    columnLongitudeStep,
    rowLongitudeStep,
    longitude,
    columnLatitudeStep,
    rowLatitudeStep,
    latitude,
  ] = grid.horizontal.affine;

  if (rowLatitudeStep <= 0) {
    return grid.horizontal;
  }

  const lastRow = grid.dimensions[1] - 1;

  return {
    ...grid.horizontal,
    affine: [
      columnLongitudeStep,
      -rowLongitudeStep,
      longitude + rowLongitudeStep * lastRow,
      columnLatitudeStep,
      -rowLatitudeStep,
      latitude + rowLatitudeStep * lastRow,
    ],
  };
}

/**
 * Reverses caller-owned prepared arrays in place, using one temporary row per array.
 * GridReader progress snapshots are independent copies; cached decoded chunks remain untouched.
 * This forecast has shared time heights, so only values, readiness and XY placement need reversing.
 */
function orientForecastGrid(grid: PreparedGrid): PreparedGrid {
  const horizontal = northUpPlacement(grid);

  if (horizontal === grid.horizontal) {
    return grid;
  }

  const [width, height, depth] = grid.dimensions;

  for (const values of [grid.values, grid.readiness]) {
    const savedRow = values.slice(0, width);

    for (let time = 0; time < depth; time++) {
      const timeOffset = time * width * height;

      for (let row = 0; row < Math.floor(height / 2); row++) {
        const firstRowOffset = timeOffset + row * width;
        const lastRowOffset = timeOffset + (height - row - 1) * width;
        savedRow.set(values.subarray(firstRowOffset, firstRowOffset + width));
        values.copyWithin(firstRowOffset, lastRowOffset, lastRowOffset + width);
        values.set(savedRow, lastRowOffset);
      }
    }
  }

  return {
    ...grid,
    horizontal,
    changedRegion: {
      start: [
        grid.changedRegion.start[0],
        height - grid.changedRegion.end[1],
        grid.changedRegion.start[2],
      ],
      end: [
        grid.changedRegion.end[0],
        height - grid.changedRegion.start[1],
        grid.changedRegion.end[2],
      ],
    },
  };
}

/** S3 returns 403 for absent metadata keys; preserve errors for actual data chunks. */
async function fetchForecast(request: Request): Promise<Response> {
  const response = await fetch(request);

  return response.status === 403 &&
    /\/(?:zarr\.json|\.zarray|\.zattrs|\.zgroup|\.zmetadata)$/.test(new URL(request.url).pathname)
    ? new Response(null, { status: 404, statusText: 'Not Found' })
    : response;
}
