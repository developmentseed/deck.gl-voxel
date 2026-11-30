/** Float32 slots per merged cell run, including the reserved final slot. */
export const CELL_RUN_STRIDE = 8;

/** Offsets inside each run in CellMesh.instances. Z and ground are physical meters. */
export const CELL_RUN_OFFSETS = {
  x: 0,
  y: 1,
  zStart: 2,
  zEnd: 3,
  ground: 4,
  bin: 5,
  elevationScale: 6,
  reserved: 7,
} as const;
