/** Fixed-step reference traversal, kept independent of the accelerated marcher. */
fn marchVolume(origin: vec3f, direction: vec3f, start: f32, end: f32, step: f32) -> vec4f {
  let opacityDirection = (voxel.volumeToOpacity * vec4f(direction, 0.0)).xyz;
  let opacityUnitsPerGridUnit = length(opacityDirection) / voxel.opacityUnitDistance;
  var accumulated = vec4f(0.0);
  var t = start;

  for (var i = 0u; i < u32(voxel.maxSteps); i++) {
    if (t >= end || accumulated.a >= 0.995) {
      break;
    }

    let dt = min(step, end - t);
    let position = origin + direction * (t + dt * 0.5);
    let sample = sampleScalar(position);

    if (sample.y > 1e-8) {
      let color = sampleColor(sample.x, position);
      let alpha = correctOpacity(color.a, dt * opacityUnitsPerGridUnit * voxel.density);

      accumulated += (1.0 - accumulated.a) * vec4f(color.rgb * alpha, alpha);
    }

    t += dt;
  }

  return accumulated;
}
