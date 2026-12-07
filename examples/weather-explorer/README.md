# Weather explorer example

Loads remote Zarr v3 data with `ZarrVoxelLayer`. Run it with `pnpm dev:weather-explorer`.

```ts
import { ZarrVoxelLayer } from '@developmentseed/deck.gl-voxel-zarr';
import { datasets } from './src/datasets.js';

const dataset = datasets['aifs-temperature'];

const layer = new ZarrVoxelLayer({
  id: 'temperature',
  source: dataset.storeUrl,
  sourceOptions: dataset.sourceOptions,
  renderMode: 'volume',
  valueRange: dataset.valueRange,
  transferFunction: dataset.transferFunction,
});
```
