`deck.gl-voxel-zarr` loads Zarr arrays from URLs or readable stores through `ZarrVoxelLayer`. GeoZarr metadata describes spatial placement and resolution levels. Icechunk supplies a readable Zarr store, so it uses the same metadata and rendering paths.

```ts
import { ZarrVoxelLayer } from 'deck.gl-voxel-zarr';

const layer = new ZarrVoxelLayer({
  id: 'clouds',
  renderMode: 'volume',
  source: 'https://example.com/volume.zarr/',
  sourceOptions: {
    field: 'fraction_of_cloud_cover',
    verticalDimension: 'height',
    verticalCoordinates: 'height',
  },
  frameIndex: 0,
});
```

`openZarrVolumeReader` opens plain or GeoZarr-described arrays as dense readers. Plain arrays require axes, origin and spacing in `layout`. The built-in reader accepts `float32` values and returns a `ZarrVolumeReader` with its selected `levelPath`. Use `fixedDimensionIndices` to choose a fixed index for each extra stored dimension.

Custom derived data can use `createChunkedVolumeReader` to share camera selection, decoded caches and resampling. It returns a `VolumeReader` without requiring Zarr metadata. The [GFS example](../../examples/maplibre/src/gfs-wind.ts) computes wind magnitude from decoded components. Its [store opener](../../examples/maplibre/src/gfs-store.ts) owns the Icechunk-specific setup.

`openZarrCellReader` opens the supported GeoZarr cell schema as a `CellReader`. That schema requires north-up EPSG:3857 grids, aligned powers-of-two resolution levels, uniform vertical coordinates in meters, ground elevations and native validity. These are this reader's requirements, rather than requirements for every GeoZarr dataset.

`CellTile.columnOffset` and `rowOffset` locate a tile in native cells. Its `levelIndex` selects the stored scalar resolution, with zero selecting native resolution. `CellReader.updateView` updates the camera and displayed field selection.

The source directories follow their responsibilities:

| Directory     | Responsibility                                                                        |
| ------------- | ------------------------------------------------------------------------------------- |
| `zarr/`       | Store access, consolidated catalogs and shared GeoZarr metadata interpretation        |
| `volume/`     | Dense reader contracts, opening, camera selection, assembly and Deck lifecycle        |
| `cells/`      | Cell reader contracts, opening, camera selection, tile preparation and Deck lifecycle |
| `projection/` | Geographic-to-Web-Mercator resampling without storage access                          |
| `cache/`      | Decoded-value caching and request priorities shared by both modes                     |
| `deck/`       | Byte-request hooks and property comparisons used by Deck loading layers               |

Both `volume/` and `cells/` use `types.ts` for contracts, `open.ts` for initialization, `reader.ts` for stateful CPU reading, `selection.ts` for camera calculations and `layer.ts` for Deck lifecycle. The rendering package owns GPU resources.
