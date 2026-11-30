import type { Viewport } from '@deck.gl/core';
import { Matrix4 } from '@math.gl/core';
import { getExtent, getVoxelVolumeToCommon } from './coordinates.js';
import { VOLUME_DEFAULTS } from './defaults.js';
import type { RaymarchVoxelLayerProps } from './types.js';

/**
 * Float32 indices matching the field alignment in the WGSL VoxelUniforms struct.
 * @see https://www.w3.org/TR/WGSL/#alignment-and-size
 */
const OFFSETS = {
  clipToVolume: 0,
  viewport: 16,
  dimensions: 20,
  clipMin: 24,
  clipMax: 28,
  valueRange: 32,
  stepSize: 36,
  renderMode: 40,
  volumeToView: 44,
  normalToView: 60,
  volumeToOpacity: 76,
} as const;

/** Codes for coloring by data value (0) or position on X, Y or Z (1 to 3). */
const COLOR_COORDINATES = { value: 0, x: 1, y: 2, z: 3 } as const;

/** The numbers the pixel shader uses to select a render mode. */
const RENDER_MODES = { volume: 0, isosurface: 1 } as const;

/** Buffer size for four 64-byte matrices and seven 16-byte groups, including WGSL padding. */
export const VOXEL_UNIFORM_BYTES = (4 * 16 + 7 * 4) * Float32Array.BYTES_PER_ELEMENT;

/** Float32 offsets for the fields in OutlineUniforms in WGSL. */
export const BOUNDS_OFFSETS = {
  volumeToClip: 0,
  camera: 16,
  rearPass: 20,
  pixelRatio: 21,
  viewportSize: 22,
} as const;

/** Buffer size in bytes for a matrix, a four-number camera and four draw settings. */
export const BOUNDS_UNIFORM_BYTES = (16 + 4 + 4) * Float32Array.BYTES_PER_ELEMENT;

/**
 * Packs validated camera and style settings for the raymarch and bounds shaders.
 * The inverse camera transform reconstructs rays in normalized grid coordinates.
 * Normals use the inverse transpose to stay perpendicular after nonuniform scaling.
 * Opacity distances include model scale and shear, but exclude map projection and camera zoom.
 * Bounds use a camera point (w = 1) for perspective and a direction (w = 0) for orthographic views.
 *
 * @param canvasSize - Full drawing-buffer width and height in device pixels.
 * @param pixelRatio - Device pixels per CSS pixel.
 * @param hasDepth - Whether scene depth is available for this view.
 * @returns Packed volume settings, with bounds settings included when showBounds is enabled.
 * @throws {Error} If the camera transform can't be inverted or the settings overflow float32.
 * @see https://pbr-book.org/4ed/Geometry_and_Transformations/Applying_Transformations#Normals
 */
export function createVoxelUniforms(
  props: RaymarchVoxelLayerProps,
  viewport: Viewport,
  canvasSize: readonly [number, number],
  pixelRatio: number,
  hasDepth: boolean,
): { volume: Float32Array; bounds: Float32Array | undefined } {
  const values = new Float32Array(VOXEL_UNIFORM_BYTES / Float32Array.BYTES_PER_ELEMENT);
  const spacing = props.volume.spacing ?? [1, 1, 1];
  const clip = props.clipBounds ?? VOLUME_DEFAULTS.clipBounds;
  const opacityUnitDistance = props.opacityUnitDistance ?? Math.min(...spacing.map(Math.abs));

  const volumeToView = new Matrix4(viewport.viewMatrix).multiplyRight(
    getVoxelVolumeToCommon(props, viewport),
  );
  const volumeToClip = new Matrix4(viewport.projectionMatrix).multiplyRight(volumeToView);
  const determinant = volumeToClip.determinant();

  if (!Number.isFinite(determinant) || determinant === 0) {
    throw new Error('Voxel transform must be finite and invertible.');
  }

  const viewToVolume = volumeToView.clone().invert();
  let bounds: Float32Array | undefined;

  if (props.showBounds) {
    bounds = new Float32Array(BOUNDS_UNIFORM_BYTES / Float32Array.BYTES_PER_ELEMENT);
    bounds.set(volumeToClip, BOUNDS_OFFSETS.volumeToClip);
    // Perspective clip W is minus view Z; orthographic clip W remains one.
    const perspective = viewport.projectionMatrix[15] === 0;
    const camera = perspective
      ? viewToVolume.transformAsPoint([0, 0, 0])
      : viewToVolume.transformAsVector([0, 0, 1]);

    bounds.set([...camera, perspective ? 1 : 0], BOUNDS_OFFSETS.camera);
    bounds[BOUNDS_OFFSETS.pixelRatio] = pixelRatio;
    bounds.set(
      [viewport.width * pixelRatio, viewport.height * pixelRatio],
      BOUNDS_OFFSETS.viewportSize,
    );
  }

  values.set(volumeToClip.invert(), OFFSETS.clipToVolume);
  values.set(volumeToView, OFFSETS.volumeToView);
  values.set(viewToVolume.transpose(), OFFSETS.normalToView);
  values.set(
    new Matrix4(props.modelMatrix ?? undefined)
      .setColumn(3, [0, 0, 0, 1])
      .scale(getExtent(props.volume)),
    OFFSETS.volumeToOpacity,
  );
  values.set(
    [
      viewport.x * pixelRatio,
      canvasSize[1] - (viewport.y + viewport.height) * pixelRatio,
      viewport.width * pixelRatio,
      viewport.height * pixelRatio,
    ],
    OFFSETS.viewport,
  );

  values.set(
    [...props.volume.dimensions, props.maxSteps ?? VOLUME_DEFAULTS.maxSteps],
    OFFSETS.dimensions,
  );
  values.set([clip[0], clip[1], clip[2], 0], OFFSETS.clipMin);
  values.set([clip[3], clip[4], clip[5], 0], OFFSETS.clipMax);

  values.set(
    [
      ...(props.valueRange ?? VOLUME_DEFAULTS.valueRange),
      props.density ?? VOLUME_DEFAULTS.density,
      props.opacity ?? VOLUME_DEFAULTS.opacity,
    ],
    OFFSETS.valueRange,
  );
  values.set(
    [
      props.stepSize ?? VOLUME_DEFAULTS.stepSize,
      props.sampling === 'nearest' ? 1 : 0,
      hasDepth ? 1 : 0,
      COLOR_COORDINATES[props.colorBy ?? VOLUME_DEFAULTS.colorBy],
    ],
    OFFSETS.stepSize,
  );
  values.set(
    [
      RENDER_MODES[props.renderMode ?? VOLUME_DEFAULTS.renderMode],
      props.isovalue ?? VOLUME_DEFAULTS.isovalue,
      opacityUnitDistance,
    ],
    OFFSETS.renderMode,
  );

  if (!values.every(Number.isFinite) || (bounds && !bounds.every(Number.isFinite))) {
    throw new Error('Voxel camera and style uniforms must be representable as float32.');
  }

  return { volume: values, bounds };
}
