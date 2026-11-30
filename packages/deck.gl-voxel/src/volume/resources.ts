import { Buffer, type Device, Texture } from '@luma.gl/core';
import { Model } from '@luma.gl/engine';
import { packVolume } from './input.js';
import { voxelShader } from './shaders/raymarch.wgsl.js';
import type { RaymarchVoxelLayerProps, VoxelData } from './types.js';
import { VOXEL_UNIFORM_BYTES } from './uniforms.js';

/** GPU objects owned by one raymarch renderer. Input arrays remain caller-owned. */
export interface VoxelResources {
  /** Draw pipeline and resource bindings. */
  readonly model: Model;

  /** Per-draw camera and style settings. */
  readonly uniforms: Buffer;

  /** Scalar values and validity flags packed in an rg32float 3D texture. */
  readonly volume: Texture;

  /** Reference to the caller's grid. A new object tells the layer to upload again. */
  readonly volumeData: VoxelData;

  /** RGBA transfer-function texture, replaced when its entry count changes. */
  transfer: Texture;

  /** Last uploaded color table, compared by identity to detect changes. */
  transferData: Uint8Array;

  /** Placeholder binding used while scene depth is unavailable. */
  readonly emptyDepth: Texture;
}

/**
 * Allocates and uploads one volume, releasing partial allocations if setup fails.
 * Binding groups and slots must match the WGSL @group and @binding declarations.
 *
 * @param props - Validated volume and layer identifier.
 * @param transferFunction - RGBA bytes defining color and opacity by data value.
 * @returns Owned resources; release them with {@link destroyVoxelResources}.
 * @throws {Error} If a GPU object cannot be allocated or uploaded.
 */
export function createVoxelResources(
  device: Device,
  props: RaymarchVoxelLayerProps,
  transferFunction: Uint8Array,
): VoxelResources {
  const owned: { destroy(): void }[] = [];

  try {
    const [width, height, depth] = props.volume.dimensions;
    const volume = device.createTexture({
      id: `${props.id}-scalars`,
      dimension: '3d',
      width,
      height,
      depth,
      format: 'rg32float',
      usage: Texture.SAMPLE | Texture.COPY_DST,
    });

    owned.push(volume);
    volume.writeData(packVolume(props.volume), { width, height, depthOrArrayLayers: depth });

    const transfer = createTransferTexture(device, props.id, transferFunction);

    owned.push(transfer);

    const emptyDepth = device.createTexture({
      id: `${props.id}-empty-depth`,
      width: 1,
      height: 1,
      format: 'depth32float',
      usage: Texture.SAMPLE | Texture.RENDER,
    });

    owned.push(emptyDepth);

    const uniforms = device.createBuffer({
      id: `${props.id}-uniforms`,
      byteLength: VOXEL_UNIFORM_BYTES,
      usage: Buffer.UNIFORM | Buffer.COPY_DST,
    });

    owned.push(uniforms);

    const model = new Model(device, {
      id: props.id,
      source: voxelShader,
      vertexCount: 3,
      topology: 'triangle-list',
      bindings: { voxel: uniforms, scalars: volume, transfer, sceneDepth: emptyDepth },
      shaderLayout: {
        attributes: [],
        bindings: [
          { name: 'voxel', type: 'uniform', group: 0, location: 0 },
          {
            name: 'scalars',
            type: 'texture',
            group: 0,
            location: 1,
            viewDimension: '3d',
            sampleType: 'unfilterable-float',
          },
          { name: 'transfer', type: 'texture', group: 0, location: 2, sampleType: 'float' },
          { name: 'sceneDepth', type: 'texture', group: 0, location: 3, sampleType: 'depth' },
        ],
      },
    });

    return {
      model,
      uniforms,
      volume,
      volumeData: props.volume,
      transfer,
      transferData: transferFunction,
      emptyDepth,
    };
  } catch (error) {
    for (const resource of owned.reverse()) {
      resource.destroy();
    }

    throw error;
  }
}

/**
 * Uploads a color table, reusing the texture when its entry count is unchanged.
 * A resized table is rebound before the old texture is released.
 *
 * @param resources - The layer's GPU objects, updated in place.
 * @param transferFunction - New color table retained by identity after upload.
 * @param id - Label for the replacement texture if the entry count changes.
 * @throws {Error} If texture allocation or upload fails.
 */
export function updateTransferTexture(
  device: Device,
  resources: VoxelResources,
  transferFunction: Uint8Array,
  id: string,
): void {
  const width = transferFunction.length / 4;

  if (resources.transfer.width === width) {
    resources.transfer.writeData(transferFunction, { width, height: 1 });
    resources.transferData = transferFunction;
    return;
  }

  const replacement = createTransferTexture(device, id, transferFunction);

  try {
    resources.model.setBindings({ transfer: replacement });
  } catch (error) {
    replacement.destroy();
    throw error;
  }

  resources.transfer.destroy();
  resources.transfer = replacement;
  resources.transferData = transferFunction;
}

/**
 * Frees the GPU objects from {@link createVoxelResources}.
 * Input arrays and scene depth belong to their suppliers.
 */
export function destroyVoxelResources(resources: VoxelResources): void {
  resources.model.destroy();
  resources.uniforms.destroy();
  resources.volume.destroy();
  resources.transfer.destroy();
  resources.emptyDepth.destroy();
}

/**
 * Creates a one-row RGBA8 texture with one texel per color-table entry.
 * The caller owns a successful allocation. Upload failures destroy it before rethrowing.
 */
function createTransferTexture(device: Device, id: string, values: Uint8Array): Texture {
  const width = values.length / 4;
  const texture = device.createTexture({
    id: `${id}-transfer`,
    width,
    height: 1,
    format: 'rgba8unorm',
    usage: Texture.SAMPLE | Texture.COPY_DST,
  });

  try {
    texture.writeData(values, { width, height: 1 });
    return texture;
  } catch (error) {
    texture.destroy();
    throw error;
  }
}
