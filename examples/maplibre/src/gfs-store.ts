import { IcechunkStore } from 'icechunk-js';
import type { Readable } from 'zarrita';

const COLLECTION = 'https://stac.dynamical.org/noaa-gfs-forecast-virtual/collection.json';

/**
 * Resolves the published GFS asset and opens its default Icechunk snapshot as a Zarr store.
 * The caller owns the store and configures any provider-specific transport here.
 * @param signal - Cancels catalog and repository initialization.
 * @returns The repository root, before selecting a variable group or reading coordinates.
 * @throws {Error} If the catalog request fails or its HTTPS Icechunk asset is missing.
 */
export async function openGfsStore(signal: AbortSignal): Promise<Readable> {
  const response = await fetch(COLLECTION, { signal });
  if (!response.ok) {
    throw new Error(`Dynamical catalog returned HTTP ${response.status}.`);
  }
  const collection: unknown = await response.json();
  return IcechunkStore.open(getIcechunkUrl(collection), { signal });
}

/** Reads the catalog's HTTPS Icechunk asset without assuming the shape of external JSON. */
function getIcechunkUrl(collection: unknown): string {
  if (typeof collection === 'object' && collection !== null && 'assets' in collection) {
    const assets = collection.assets;
    if (typeof assets === 'object' && assets !== null && 'icechunk-https' in assets) {
      const asset = assets['icechunk-https'];
      if (
        typeof asset === 'object' &&
        asset !== null &&
        'href' in asset &&
        typeof asset.href === 'string' &&
        new URL(asset.href).protocol === 'https:'
      ) {
        return asset.href;
      }
    }
  }
  throw new Error('Dynamical catalog has no HTTPS Icechunk asset.');
}
