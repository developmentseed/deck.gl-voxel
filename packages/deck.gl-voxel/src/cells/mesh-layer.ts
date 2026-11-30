import { type UpdateParameters, Viewport } from '@deck.gl/core';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import { CubeGeometry } from '@luma.gl/engine';
import type { Vector3 } from '../types.js';
import type { CellAttributes } from './attributes.js';

const commonViewports = new WeakMap<Viewport, Map<string, Viewport>>();
/** Swaps local X/Z so one height float can supply a stock matrix column without storing two zeroes per run. */
export const CELL_BASIS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1];

/**
 * Keeps the map camera while treating prepared XYZ as deck.gl common units.
 * A map viewport would scale Z from meters again. Tiles sharing an XY origin reuse this adapter.
 */
function commonViewport(viewport: Viewport, origin: Vector3): Viewport {
  let origins = commonViewports.get(viewport);
  if (!origins) {
    origins = new Map();
    commonViewports.set(viewport, origins);
  }
  const key = `${origin[0]},${origin[1]}`;
  let common = origins.get(key);
  if (!common) {
    common = new Viewport({
      id: `${viewport.id}-common-cells-${key}`,
      x: viewport.x,
      y: viewport.y,
      width: viewport.width,
      height: viewport.height,
      zoom: viewport.zoom,
      position: [
        (viewport.center[0] ?? 0) - origin[0],
        (viewport.center[1] ?? 0) - origin[1],
        (viewport.center[2] ?? 0) - origin[2],
      ],
      viewMatrix: viewport.viewMatrixUncentered,
      projectionMatrix: viewport.projectionMatrix,
      focalDistance: viewport.focalDistance,
    });
    origins.set(key, common);
  }
  return common;
}

type CommonSpaceMeshProps = { readonly cellAttributes: CellAttributes };

/** Adapts public attribute and projection inputs; SimpleMeshLayer retains its stock shaders and GPU lifetime. */
export class CommonSpaceMeshLayer extends SimpleMeshLayer<unknown, CommonSpaceMeshProps> {
  static override layerName = 'CommonSpaceMeshLayer';
  declare state: SimpleMeshLayer['state'] & { scaleSize?: 1 | 6 };

  /** Uses one local float32 position stream and a broadcast zero row instead of a low-part tuple per run. */
  override initializeState(): void {
    super.initializeState();
    const manager = this.getAttributeManager();
    if (!manager) {
      throw new Error('Cell mesh requires a primitive attribute manager.');
    }
    manager.remove(['instancePositions']);
    manager.addInstanced({
      instancePositions: { size: 3, type: 'float32', accessor: 'getPosition' },
      instancePositions64Low: {
        size: 3,
        type: 'float32',
        noAlloc: true,
        update: (attribute) => {
          attribute.constant = true;
          attribute.value = new Float32Array(3);
        },
      },
    });
    this.configureScaleAttributes();
  }

  override updateState(params: UpdateParameters<this>): void {
    if (this.state.scaleSize !== params.props.cellAttributes.scaleSize) {
      this.configureScaleAttributes();
    }
    super.updateState(params);
  }

  /**
   * Binds stock matrix columns to height alone, or height and XY sizes for cut footprints.
   * WebGPU fills missing vector components with zero. `noAlloc` keeps constant rows from allocating per-run buffers.
   * Updaters read the current layer through `this` because deck.gl transfers state between layer objects.
   */
  private configureScaleAttributes(): void {
    const manager = this.getAttributeManager();
    if (!manager) {
      throw new Error('Cell mesh requires a primitive attribute manager.');
    }
    const { scaleSize } = this.props.cellAttributes;
    manager.remove([
      'instanceModelMatrix',
      'instanceScales',
      'instanceModelMatrixCol1',
      'instanceModelMatrixCol2',
      'instanceTranslation',
    ]);
    manager.addInstanced({
      instanceScales: {
        size: scaleSize,
        type: 'float32',
        noAlloc: true,
        shaderAttributes: {
          instanceModelMatrixCol0: { size: 1, elementOffset: 0 },
          ...(scaleSize === 6
            ? {
                instanceModelMatrixCol1: { size: 2, elementOffset: 1 },
                instanceModelMatrixCol2: { size: 3, elementOffset: 3 },
              }
            : {}),
        },
      },
      instanceTranslation: {
        size: 3,
        type: 'float32',
        noAlloc: true,
        accessor: 'getTranslation',
      },
    });
    if (scaleSize === 1) {
      manager.addInstanced({
        instanceModelMatrixCol1: {
          size: 2,
          type: 'float32',
          noAlloc: true,
          update: function (this: CommonSpaceMeshLayer, attribute) {
            attribute.constant = true;
            attribute.value = new Float32Array([0, this.props.cellAttributes.footprint[1]]);
          },
        },
        instanceModelMatrixCol2: {
          size: 3,
          type: 'float32',
          noAlloc: true,
          update: function (this: CommonSpaceMeshLayer, attribute) {
            attribute.constant = true;
            attribute.value = new Float32Array([0, 0, this.props.cellAttributes.footprint[0]]);
          },
        },
      });
    }
    this.setState({ scaleSize });
  }

  /** Sets stock unlit material props because deck.gl 9.4 treats material:false as default Phong lighting. */
  override setShaderModuleProps(
    ...args: Parameters<SimpleMeshLayer['setShaderModuleProps']>
  ): void {
    const [props] = args;
    const inputs = { ...props, phongMaterial: { ...props.phongMaterial, unlit: true } };
    const viewport = props.project?.viewport;
    super.setShaderModuleProps(
      viewport instanceof Viewport
        ? {
            ...inputs,
            project: {
              ...props.project,
              viewport: commonViewport(viewport, this.props.coordinateOrigin),
            },
          }
        : inputs,
    );
  }
}

/**
 * Adapts luma.gl's indexed cube to unit dimensions and darker sides in the layer's Z/Y/X basis.
 * Only CPU geometry is shared; each stock sublayer creates and releases its own GPU copy.
 */
function unitCube(): CubeGeometry {
  const source = new CubeGeometry();
  const positions = source.attributes.POSITION?.value,
    normals = source.attributes.NORMAL?.value;
  if (!(positions instanceof Float32Array) || !(normals instanceof Float32Array)) {
    throw new Error('Cell cube requires float32 positions and normals.');
  }
  const colors = new Float32Array(positions.length);
  for (let offset = 0; offset < colors.length; offset += 3) {
    // Local X becomes physical Z, so its end faces retain the unshaded palette color.
    colors.fill(Math.abs(normals[offset] ?? 0) === 1 ? 1 : 0.84, offset, offset + 3);
  }
  return new CubeGeometry({
    attributes: {
      // CubeGeometry spans [-1, 1]; instance dimensions require a unit side length.
      POSITION: { size: 3, value: positions.map((value) => value * 0.5) },
      COLOR_0: { size: 3, value: colors },
    },
  });
}

const cube = unitCube();
/** A distinct mesh identity makes SimpleMeshLayer rebuild its model when cuts need per-run XY sizes. */
const slicedCube = new CubeGeometry({ attributes: cube.attributes });

/** Reuses distinct immutable cube identities so XY cuts rebuild the stock mesh model. */
export function getCellCubeGeometry(scaleSize: 1 | 6): CubeGeometry {
  return scaleSize === 1 ? cube : slicedCube;
}
