This MapLibre example displays ERA5 cloud cover and NOAA GFS wind speed with `ZarrVoxelLayer`.

`gfs-store.ts` resolves the catalog asset and opens an Icechunk-backed Zarr store. `gfs-wind.ts` uses Zarrita to decode the wind components and supplies derived chunks through `createChunkedVolumeReader`.

```sh
pnpm dev:maplibre
```
