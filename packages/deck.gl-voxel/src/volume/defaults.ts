/** Texture budget for one raymarch renderer, in bytes. */
export const DEFAULT_MAX_TEXTURE_BYTES = 256 * 1024 * 1024;

/** Defaults shared by Deck property metadata, validation and shader uniforms. */
export const VOLUME_DEFAULTS = {
  coordinateSystem: 'cartesian',
  valueRange: [0, 1],
  clipBounds: [0, 0, 0, 1, 1, 1],
  stepSize: 0.5,
  maxSteps: 2048,
  density: 1,
  opacity: 1,
  showBounds: false,
  sampling: 'linear',
  colorBy: 'value',
  renderMode: 'volume',
  isovalue: 0.5,
} as const;

/** Shared RGBA ramp. Higher values get warmer colors and more opacity. */
export const DEFAULT_TRANSFER_FUNCTION = createDefaultTransferFunction();

function createDefaultTransferFunction(): Uint8Array {
  const table = new Uint8Array(256 * 4);

  for (let index = 0; index < 256; index++) {
    table.set([index, Math.round(index * 0.65), 255 - index, Math.round(index * 0.12)], index * 4);
  }

  return table;
}
