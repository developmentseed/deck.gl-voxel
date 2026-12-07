Loads Zarr and GeoZarr data for volume rendering in `deck.gl-voxel`.

```sh
npm install @developmentseed/deck.gl-voxel-zarr
```

```ts
import { ZarrVoxelLayer } from '@developmentseed/deck.gl-voxel-zarr';

const layer = new ZarrVoxelLayer({
  id: 'clouds',
  renderMode: 'volume',
  source: 'https://example.com/volume.zarr/',
  sourceOptions: {
    field: 'fraction_of_cloud_cover',
    adaptive: true,
    verticalDimension: 'height',
    verticalCoordinates: 'height',
  },
  frameIndex: 0,
});
```
