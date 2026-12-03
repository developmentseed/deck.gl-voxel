/**
 * Visibility uses one JavaScript bit per display bin. Bitwise operations have
 * 32 bits so this representation supports at most 32 independently visible bins.
 */
export const MAX_CELL_BINS = 32;

/**
 * Eight float32 slots per merged vertical run in the order below. The last slot
 * is reserved so a run keeps the same layout when passed to rendering and picking.
 * Changing this order also requires updating every reader of the run arrays.
 */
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
