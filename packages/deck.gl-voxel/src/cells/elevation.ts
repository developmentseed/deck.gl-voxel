/** Physical elevation to display elevation. Local ground remains fixed. */
export function displayElevation(physical: number, ground: number, exaggeration = 1): number {
  return ground + exaggeration * (physical - ground);
}

/** Inverse of {@link displayElevation}; useful for physical-value tooltips. */
export function physicalElevation(display: number, ground: number, exaggeration = 1): number {
  return ground + (display - ground) / exaggeration;
}
