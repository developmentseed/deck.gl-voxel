import { Button } from '@deck.gl-voxel/example-ui/components/button';
import type { NormalizedClipBounds } from '@developmentseed/deck.gl-voxel';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createSliceDrag,
  FULL_BOUNDS,
  moveSlice,
  projectSliceFaces,
  type SliceAxis,
  type SliceDrag,
} from './slice-geometry.js';
import type { ExampleViewer } from './viewer.js';

/** Draggable cut faces share the renderer's camera, grid and normalized clipping state. */
export function Slices({
  view,
  bounds,
  onChange,
  onExit,
  verticalLabel = 'Elevation',
}: {
  view: ExampleViewer;
  verticalLabel?: string;
  bounds: NormalizedClipBounds;
  onChange: (bounds: NormalizedClipBounds) => void;
  onExit: () => void;
}) {
  const [, redraw] = useState(0);
  const [active, setActive] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const drag = useRef<
    | {
        pointer: number;
        axis: SliceAxis;
        side: 0 | 1;
        count: number;
        overlay: SVGSVGElement;
        projection: SliceDrag;
        viewport: { x: number; y: number };
        original: NormalizedClipBounds;
      }
    | undefined
  >(undefined);
  const cancelDrag = useCallback(() => {
    const start = drag.current;
    if (!start) {
      return;
    }

    drag.current = undefined;
    setDragging(false);
    onChange(start.original);

    if (start.overlay.hasPointerCapture(start.pointer)) {
      start.overlay.releasePointerCapture(start.pointer);
    }
  }, [onChange]);

  useEffect(() => view.subscribe(() => redraw((version) => version + 1)), [view]);
  useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drag.current) {
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
      }
    };

    // A cut can hide the focused face before the pointer is released. Listen
    // on the window so Escape still restores the cut in that case.
    window.addEventListener('keydown', cancel, true);

    return () => window.removeEventListener('keydown', cancel, true);
  }, [cancelDrag]);

  const geometry = view.getReader()?.geometry;
  const viewport = view.getViewport();
  const matrix = geometry && view.getVolumeToClip(geometry);

  if (!geometry || !viewport || !matrix) {
    return null;
  }

  const axisNames = ['Longitude', 'Latitude', verticalLabel];
  const faces = projectSliceFaces(matrix, bounds, viewport.width, viewport.height);
  const outlineFaces = projectSliceFaces(matrix, FULL_BOUNDS, viewport.width, viewport.height);
  const activeFace = faces.find((face) => `${face.axis}-${face.side}` === active);

  return (
    <>
      <svg
        className={`slice-faces ${dragging ? 'is-dragging' : ''}`}
        aria-label="Interactive slice faces"
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start || start.pointer !== event.pointerId) {
            return;
          }

          onChange(
            moveSlice(
              start.original,
              start.axis,
              start.side,
              start.projection.fractionAt(
                event.clientX - start.viewport.x,
                event.clientY - start.viewport.y,
              ),
              start.count,
              false,
            ),
          );
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointer !== event.pointerId) {
            return;
          }

          setDragging(false);
          drag.current = undefined;

          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancel={(event) => {
          if (drag.current?.pointer !== event.pointerId) {
            return;
          }
          cancelDrag();
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointer !== event.pointerId) {
            return;
          }

          setDragging(false);
          drag.current = undefined;
        }}
      >
        <g>
          {outlineFaces.map((face) => (
            <polygon
              key={`outline-${face.axis}-${face.side}`}
              className="slice-outline"
              points={face.points.map(([x, y]) => `${x + viewport.x},${y + viewport.y}`).join(' ')}
            />
          ))}
        </g>
        {faces.map((face) => {
          const { axis, side } = face;
          const key = `${axis}-${side}`;
          const fraction = bounds[axis + side * 3] ?? side;
          const count = geometry.dimensions[axis];
          const update = (value: number) => onChange(moveSlice(bounds, axis, side, value, count));

          return (
            <polygon
              key={key}
              className={`slice-face ${active === key ? 'is-active' : ''}`}
              points={face.points.map(([x, y]) => `${x + viewport.x},${y + viewport.y}`).join(' ')}
              role="slider"
              tabIndex={0}
              aria-label={`${axisNames[axis]} slice face`}
              aria-describedby="slice-instructions"
              aria-valuemin={side === 0 ? 0 : bounds[axis] * count}
              aria-valuemax={side === 1 ? count : (bounds[axis + 3] ?? 1) * count}
              aria-valuenow={fraction * count}
              aria-valuetext={view.getSliceLabel(axis, fraction)}
              onPointerEnter={() => {
                if (!drag.current) {
                  setActive(key);
                }
              }}
              onPointerLeave={() => {
                if (!drag.current) {
                  setActive(undefined);
                }
              }}
              onFocus={() => setActive(key)}
              onBlur={() => {
                if (!drag.current) {
                  setActive(undefined);
                }
              }}
              onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary || drag.current) {
                  return;
                }

                event.preventDefault();
                event.stopPropagation();

                const projection = createSliceDrag(
                  matrix,
                  axis,
                  fraction,
                  viewport.width,
                  viewport.height,
                  event.clientX - viewport.x,
                  event.clientY - viewport.y,
                );
                const overlay = event.currentTarget.ownerSVGElement;

                if (!projection || !overlay) {
                  return;
                }

                event.currentTarget.focus({ preventScroll: true });
                setActive(key);
                setDragging(true);
                drag.current = {
                  pointer: event.pointerId,
                  axis,
                  side,
                  count,
                  overlay,
                  projection,
                  viewport,
                  original: bounds,
                };

                // A cut can hide or reorder its own face. Capture on the overlay
                // so dragging continues when the pointer crosses another face or edge.
                overlay.setPointerCapture(event.pointerId);
              }}
              onKeyDown={(event) => {
                if (
                  ![
                    'ArrowLeft',
                    'ArrowRight',
                    'ArrowUp',
                    'ArrowDown',
                    'Home',
                    'End',
                    'Escape',
                  ].includes(event.key)
                ) {
                  return;
                }

                event.preventDefault();
                event.stopPropagation();
                if (event.key === 'Escape') {
                  if (drag.current) {
                    cancelDrag();
                  } else {
                    onExit();
                  }
                } else {
                  update(
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? 1
                        : fraction +
                          (['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : -1) / count,
                  );
                }
              }}
            />
          );
        })}
      </svg>
      <div className="slice-hint" id="slice-instructions">
        <span>
          {activeFace
            ? `${axisNames[activeFace.axis]}: ${view.getSliceLabel(activeFace.axis, bounds[activeFace.axis + activeFace.side * 3] ?? 0)}`
            : 'Drag a face to slice. Arrow keys move one cell. Esc finishes.'}
        </span>
        <Button variant="outline" size="sm" onClick={() => onChange(FULL_BOUNDS)}>
          Reset slices
        </Button>
        <Button variant="ghost" size="sm" onClick={onExit}>
          Done
        </Button>
      </div>
    </>
  );
}
