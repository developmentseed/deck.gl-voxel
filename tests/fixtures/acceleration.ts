import type { VoxelData } from '@developmentseed/deck.gl-voxel';

/** Odd dimensions, empty blocks, constant regions, and one-cell features crossing block boundaries. */
export function createAccelerationVolume(): VoxelData {
  const dimensions = [65, 33, 49] as const;
  const [width, height, depth] = dimensions;
  const values = new Float32Array(width * height * depth).fill(Number.NaN);
  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let value = Number.NaN;
        if (x < 20 && y < 20 && z < 26) {
          value = 0.25;
        } else if (x > 41 && y > 14 && z > 22) {
          value = (x + y + z) / (width + height + depth);
        } else if (x === 31 || z === 32 || (y === 16 && x > 20)) {
          value = 0.5;
        }
        values[x + width * (y + height * z)] = value;
      }
    }
  }
  return {
    dimensions,
    values,
    origin: [-16, -12, -8],
    spacing: [32 / width, 24 / height, 16 / depth],
  };
}
