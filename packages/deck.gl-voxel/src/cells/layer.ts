import {
  CompositeLayer,
  type GetPickingInfoParams,
  type PickingInfo,
  type UpdateParameters,
} from '@deck.gl/core';
import { type PreparedCells, prepareCells } from './attributes.js';
import { getCellMeshBounds } from './bounds.js';
import { CELL_BASIS, CommonSpaceMeshLayer, getCellCubeGeometry } from './mesh-layer.js';
import type { CellClipBounds, VoxelCellLayerProps } from './types.js';

/** Renders an immutable cell mesh. Callers retain input arrays; sublayers release GPU resources. */
export type CellLayerProps = Omit<
  VoxelCellLayerProps,
  'renderMode' | 'volume' | 'clipBounds' | 'physicalClipBounds'
> & {
  /** Kept common X/Y and physical-meter Z bounds, applied before exaggeration. */
  readonly clipBounds?: CellClipBounds;
};

/**
 * Closed instanced cuboids rendered with unmodified SimpleMeshLayer shaders.
 * Axis-aligned clipping rebuilds compact attributes and closes the exposed physical cut faces before exaggeration.
 * The camera near plane remains uncapped; inside-cell views and picking use the visible exit surfaces.
 * Stable local common-space origins preserve small footprints without camera-dependent buffer rebuilds.
 * Pass new mesh, palette and clip-bound objects when inputs change. Converted CPU attributes are weakly cached
 * by source mesh identity; stock sublayers own and release every GPU resource.
 * GPU picking identifies a source run; CPU picking resolves its native cell index and displayed level's stored value.
 */
export class CellLayer extends CompositeLayer<CellLayerProps> {
  static override layerName = 'CellLayer';
  static override defaultProps = {
    exaggeration: 1,
    visibleBins: 0xffffffff,
    pickable: false,
    parameters: {
      depthWriteEnabled: true,
      depthCompare: 'less',
      cullMode: 'none',
      blendColorOperation: 'add',
      blendColorSrcFactor: 'one',
      blendColorDstFactor: 'zero',
      blendAlphaOperation: 'add',
      blendAlphaSrcFactor: 'one',
      blendAlphaDstFactor: 'zero',
    },
  };
  declare state: { prepared?: PreparedCells };

  /** Returns the clipped cuboid envelope in displayed common XYZ without a device or encoded attributes. */
  override getBounds(): [number[], number[]] | null {
    const { mesh, clipBounds } = this.props;
    if (!mesh.count) {
      return null;
    }
    const bounds = getCellMeshBounds(mesh, this.props.exaggeration ?? 1, undefined, clipBounds);
    if (bounds[0] >= bounds[3] || bounds[1] >= bounds[4] || bounds[2] >= bounds[5]) {
      return null;
    }
    return [bounds.slice(0, 3), bounds.slice(3)];
  }

  override initializeState(): void {
    if (this.context.device.type !== 'webgpu') {
      throw new Error('CellLayer requires WebGPU.');
    }
    this.setState({});
  }

  override updateState({ props }: UpdateParameters<this>): void {
    this.setState({ prepared: prepareCells(props) });
  }

  override renderLayers(): CommonSpaceMeshLayer | null {
    const prepared = this.state.prepared;
    if (!prepared?.geometry.count) {
      return null;
    }
    return new CommonSpaceMeshLayer(
      this.getSubLayerProps({
        id: 'cuboids',
        mesh: getCellCubeGeometry(prepared.geometry.scaleSize),
        data: prepared.data,
        cellAttributes: prepared.geometry,
        material: false,
        coordinateSystem: 'cartesian',
        coordinateOrigin: prepared.commonOrigin,
        modelMatrix: CELL_BASIS,
      }),
    );
  }

  override getPickingInfo({ info }: GetPickingInfoParams): PickingInfo {
    const run = this.state.prepared?.geometry.runIndices[info.index];
    info.index = run ?? -1;
    info.object = run === undefined ? undefined : { mesh: this.props.mesh, runIndex: run };
    return info;
  }
}
