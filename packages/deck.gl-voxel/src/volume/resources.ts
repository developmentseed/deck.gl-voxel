import { Buffer, type Device, type Sampler, Texture, type TextureView } from '@luma.gl/core';
import { Computation, Model } from '@luma.gl/engine';
import {
  COARSE_BOUNDS_WORKGROUP_SIZE,
  createOpacityRangeTable,
  getScalarBoundsLayout,
} from './acceleration.js';
import { packVolume } from './input.js';
import { blockBoundsShader, coarseBoundsShader } from './shaders/acceleration.wgsl.js';
import { filteredVoxelShader, voxelShader } from './shaders/raymarch.wgsl.js';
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

  /** Conservative scalar hierarchy, rebuilt only with the volume. */
  readonly scalarBounds: Texture;

  /** Clamp-to-edge filtering for transfer colors and, where supported, float32 scalars. */
  readonly sampler: Sampler;

  /** Whether the device enables native filtering for the float32 scalar texture. */
  readonly filterableScalars: boolean;

  /** Range maxima over transfer alpha, refreshed with the transfer function. */
  opacityRanges: Texture;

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

    const scalarBounds = createScalarBounds(device, volume, props.id);
    owned.push(scalarBounds);
    const filterableScalars = device.features.has('float32-filterable');
    const sampler = device.createSampler({
      minFilter: 'linear',
      magFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    owned.push(sampler);

    const transfer = createTransferTexture(device, props.id, transferFunction);

    owned.push(transfer);
    const opacityRanges = createOpacityTexture(device, props.id, transferFunction);
    owned.push(opacityRanges);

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
      source: filterableScalars ? filteredVoxelShader : voxelShader,
      vertexCount: 3,
      topology: 'triangle-list',
      bindings: {
        voxel: uniforms,
        scalars: volume,
        transfer,
        sceneDepth: emptyDepth,
        scalarBounds,
        opacityRanges,
        volumeSampler: sampler,
      },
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
            sampleType: filterableScalars ? 'float' : 'unfilterable-float',
          },
          { name: 'transfer', type: 'texture', group: 0, location: 2, sampleType: 'float' },
          { name: 'sceneDepth', type: 'texture', group: 0, location: 3, sampleType: 'depth' },
          {
            name: 'scalarBounds',
            type: 'texture',
            group: 0,
            location: 4,
            viewDimension: '3d',
            sampleType: 'unfilterable-float',
          },
          { name: 'opacityRanges', type: 'texture', group: 0, location: 5, sampleType: 'float' },
          {
            name: 'volumeSampler',
            type: 'sampler',
            group: 0,
            location: 6,
            samplerType: 'filtering',
          },
        ],
      },
    });

    return {
      model,
      uniforms,
      volume,
      volumeData: props.volume,
      scalarBounds,
      sampler,
      filterableScalars,
      opacityRanges,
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
    const table = createOpacityRangeTable(transferFunction);
    resources.opacityRanges.writeData(table.values, { width, height: table.height });
    resources.transferData = transferFunction;
    return;
  }

  const replacement = createTransferTexture(device, id, transferFunction);
  let ranges: Texture | undefined;

  try {
    ranges = createOpacityTexture(device, id, transferFunction);
    resources.model.setBindings({ transfer: replacement, opacityRanges: ranges });
  } catch (error) {
    replacement.destroy();
    ranges?.destroy();
    throw error;
  }

  resources.transfer.destroy();
  resources.opacityRanges.destroy();
  resources.transfer = replacement;
  resources.opacityRanges = ranges;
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
  resources.scalarBounds.destroy();
  resources.sampler.destroy();
  resources.opacityRanges.destroy();
  resources.transfer.destroy();
  resources.emptyDepth.destroy();
}

/** The small alpha table changes independently of the volume's scalar hierarchy. */
function createOpacityTexture(device: Device, id: string, transfer: Uint8Array): Texture {
  const { values, width, height } = createOpacityRangeTable(transfer);
  const texture = device.createTexture({
    id: `${id}-opacity-ranges`,
    width,
    height,
    format: 'r8unorm',
    usage: Texture.SAMPLE | Texture.COPY_DST,
  });
  try {
    texture.writeData(values, { width, height });
    return texture;
  } catch (error) {
    texture.destroy();
    throw error;
  }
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

/**
 * Builds a small GPU texture recording each block's minimum, maximum, and data validity.
 * A one-cell border includes neighbors used when interpolating near a block edge.
 * Coarser levels combine these summaries so rays can skip larger invisible regions.
 *
 * The caller owns the returned texture. Compute pipelines and temporary level views
 * are released after submission. Submitted commands retain the native objects until execution
 * finishes, and the GPU queue orders this build before rendering.
 */
function createScalarBounds(device: Device, scalars: Texture, id: string): Texture {
  const layout = getScalarBoundsLayout([scalars.width, scalars.height, scalars.depth]);
  const [width, height, depth] = layout.dimensions;
  const texture = device.createTexture({
    id: `${id}-bounds`,
    dimension: '3d',
    width,
    height,
    depth,
    mipLevels: layout.mipLevels,
    format: 'rgba32float',
    usage: Texture.SAMPLE | Texture.STORAGE,
  });
  const computations: Computation[] = [];
  const views: TextureView[] = [];

  try {
    for (let level = 0; level < layout.mipLevels; level++) {
      views.push(
        texture.createView({
          dimension: '3d',
          baseMipLevel: level,
          mipLevelCount: 1,
          arrayLayerCount: 1,
        }),
      );
    }

    const bindings = [
      {
        name: 'source',
        type: 'texture',
        group: 0,
        location: 0,
        viewDimension: '3d',
        sampleType: 'unfilterable-float',
      },
      {
        name: 'outputBounds',
        type: 'storage',
        group: 0,
        location: 1,
        viewDimension: '3d',
        format: 'rgba32float',
        access: 'write-only',
      },
    ] as const;

    const blockBounds = new Computation(device, {
      id: `${id}-block-bounds`,
      source: blockBoundsShader,
      shaderLayout: { bindings: [...bindings] },
    });
    computations.push(blockBounds);

    const coarseBounds = new Computation(device, {
      id: `${id}-coarse-bounds`,
      source: coarseBoundsShader,
      shaderLayout: { bindings: [...bindings] },
    });
    computations.push(coarseBounds);

    for (let level = 0; level < layout.mipLevels; level++) {
      const outputView = views[level];
      const source = level === 0 ? scalars : views[level - 1];

      if (!source || !outputView) {
        throw new Error('Missing volume hierarchy texture view.');
      }

      const computation = level === 0 ? blockBounds : coarseBounds;
      computation.setBindings({ source, outputBounds: outputView });
      const pass = device.beginComputePass({ id: `${id}-bounds-${level}` });

      try {
        const blocksPerWorkgroup = level === 0 ? 1 : COARSE_BOUNDS_WORKGROUP_SIZE;
        computation.dispatch(
          pass,
          Math.ceil(Math.max(1, width >> level) / blocksPerWorkgroup),
          Math.ceil(Math.max(1, height >> level) / blocksPerWorkgroup),
          Math.ceil(Math.max(1, depth >> level) / blocksPerWorkgroup),
        );
      } finally {
        pass.end();
      }
    }

    device.submit();
    return texture;
  } catch (error) {
    texture.destroy();
    throw error;
  } finally {
    for (const computation of computations) {
      computation.destroy();
    }

    for (const view of views) {
      view.destroy();
    }
  }
}
