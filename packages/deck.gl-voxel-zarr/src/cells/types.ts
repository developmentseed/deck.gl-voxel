import type { GeoZarrMetadata } from '@developmentseed/geozarr';
import type { CellGrid, CellMesh, Vector3 } from 'deck.gl-voxel';
import type { Chunk } from 'zarrita';
import type { ZarrStorageOptions } from '../storage/types.js';

/** Field group path and its relative paths for physical Z, ground elevations and native validity. */
export interface CellFieldOptions {
  readonly path: string;
  readonly verticalCoordinates: string;
  readonly groundElevation: string;
  readonly validity: string;
}

/** One field's grid metadata, with common X/Y coordinates and physical-meter Z coordinates. */
export interface CellField {
  readonly path: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly metadata: GeoZarrMetadata;
  readonly dimensions: Vector3;
  readonly origin: Vector3;
  readonly spacing: Vector3;
  readonly groundRange: readonly [number, number];
  readonly options: CellFieldOptions;
}

/**
 * A displayed native XY tile, replaced as its stored values refine.
 * Bounds use displayed common XYZ at the current exaggeration. Treat mesh arrays as immutable.
 */
export interface CellTile {
  readonly id: string;
  readonly field: CellField;
  /** Starting column on the field's native grid, measured in cells. */
  readonly columnOffset: number;
  /** Starting row on the field's native grid, measured in cells. */
  readonly rowOffset: number;
  /** Stored scalar overview, with zero selecting the finest XY resolution. */
  readonly levelIndex: number;
  readonly mesh: CellMesh;
  readonly bounds: readonly [number, number, number, number, number, number];
}

/** Concurrency and retained CPU budgets. The application reports displayed GPU buffers separately. */
interface CellReaderSettings {
  /**
   * Chooses the storage type when the input is a URL.
   * For Icechunk this also chooses which repository snapshot to open.
   * Leave this unset when passing a store that is already open.
   */
  readonly storage?: ZarrStorageOptions;

  /** Number of opaque display categories, from 1 to 32. */
  readonly binCount: number;
  /** Increasing finite scalar range mapped to the first and last display categories. */
  readonly valueRange: readonly [number, number];
  /**
   * Retained decoded chunk bytes, excluding in-flight reads.
   * @default 201326592
   */
  readonly maxCacheBytes?: number;
  /**
   * Retained prepared mesh bytes. Displayed tiles remain pinned.
   * @default 268435456
   */
  readonly maxMeshBytes?: number;
  /**
   * Concurrent logical chunk reads, including shared scalar and coverage requests.
   * @default 6
   */
  readonly maxRequests?: number;
  /** URL-source transport. Preserve Range headers and cancellation. Opened stores own their transport. */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** Cancels opening and subsequent reads. Disposal removes this subscription. */
  readonly signal?: AbortSignal;
}

/** Supported GeoZarr cell-field selection, display bins and bounded CPU reads. */
export type ZarrCellReaderOptions = CellReaderSettings &
  (
    | { readonly fields: readonly CellFieldOptions[] }
    | {
        readonly field: string;
        readonly verticalCoordinates: string;
        readonly groundElevation: string;
        readonly validity: string;
      }
  );

/**
 * Retained CPU memory and tile-loading totals, excluding decoding in progress and GPU copies.
 */
export interface CellReaderStats {
  /** Tile read and mesh-preparation jobs currently running. */
  readonly activeTileLoads: number;
  /** Visible tiles awaiting their requested scalar overview, including active loads. Zero while paused. */
  readonly pendingTileCount: number;
  readonly cacheBytes: number;
  /** Distinct mesh-cache backing bytes. Native arrays shared between scalar levels count once. */
  readonly meshBytes: number;
  /** Total mesh preparations performed by this reader, including repeated tiles at different overviews. */
  readonly preparedMeshCount: number;
  readonly preparationMs: number;
  /** Prepared meshes reused from the mesh cache. */
  readonly meshCacheHits: number;
  readonly errors: readonly string[];
  /** Retained mesh bytes exceed the soft budget because displayed meshes remain pinned. */
  readonly meshBudgetExceeded: boolean;
}

/** One visible native XY tile and its requested stored scalar resolution. */
export interface CellTileSelection {
  readonly id: string;
  readonly field: CellField;
  /** Starting column on the field's native grid, measured in cells. */
  readonly columnOffset: number;
  /** Starting row on the field's native grid, measured in cells. */
  readonly rowOffset: number;
  readonly levelIndex: number;
  readonly priority: number;
}

/** Reads a decoded cell-region through the reader's array and chunk caches. */
export type CellRegionReader = (
  path: string,
  indexRanges: readonly (readonly [number, number])[],
  signal: AbortSignal,
) => Promise<Chunk<'float32' | 'uint8'>>;

/** Native validity and ground data reused while only scalar resolution changes. */
export type CellCoverage = Pick<CellGrid, 'validity' | 'ground' | 'elevationScales'>;
