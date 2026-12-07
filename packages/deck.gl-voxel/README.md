A deck.gl layer for rendering 3D gridded data as translucent volumes, isosurfaces or opaque cells.

```sh
npm install @developmentseed/deck.gl-voxel
```

```ts
import { VoxelLayer } from '@developmentseed/deck.gl-voxel';

const layer = new VoxelLayer({
  id: 'density',
  renderMode: 'volume',
  volume: {
    values: new Float32Array(8).fill(0.5),
    dimensions: [2, 2, 2],
  },
});
```
