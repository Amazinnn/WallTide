import { createProgram } from './gl'
import { gpuPalette, paletteShader, type SpectrumGradient } from './palette'

// Perspective point scaling and per-point tint adapted from the Three.js
// custom-attributes particles example (MIT). The disc is procedural.
const vertex = `#version 300 es
precision highp float;
uniform vec4 motion;
uniform float pixels;
uniform float paletteAngle;
out vec2 palettePosition;
out float light;
void main() {
  float turn = float(gl_VertexID % 120) / 120.0;
  float layer = float(gl_VertexID / 120);
  float lane = mod(layer, 16.0) / 15.0;
  float front = layer < 16.0 ? 1.0 : -1.0;
  float angle = turn * 6.2831853;
  float time = motion.x;
  float waves = sin(angle * 4.0 - time * 1.8 + lane * 8.0) * motion.z
    + sin(angle * 11.0 + time * 2.8 - lane * 12.0) * motion.w * 0.45;
  float latitude = asin(lane * 0.91 + 0.065);
  float depth = front * cos(latitude);
  float radius = sin(latitude) * (0.87 + waves * 0.18);
  vec3 p = vec3(cos(angle) * radius, sin(angle) * radius, depth + waves * 0.44);
  p.y = p.y * 0.90 + p.z * 0.30;
  float cameraDepth = 2.7 - p.z * 0.70;
  float perspective = 2.20 / cameraDepth;
  gl_Position = vec4(p.xy * perspective * (0.94 + motion.y * 0.12), 0.0, 1.0);
  gl_PointSize = clamp(pixels * perspective * (1.0 + max(waves, 0.0) * 0.8), 1.1, 4.5);
  palettePosition = vec2(fract(1.25 - turn - paletteAngle), 1.0);
  light = (0.17 + lane * 0.28 + max(waves, 0.0) * 0.38) * (front > 0.0 ? 1.0 : 0.54);
}`

const fragment = `#version 300 es
precision highp float;
in vec2 palettePosition;
in float light;
out vec4 pixel;
${paletteShader}
void main() {
  float alpha = light * (1.0 - smoothstep(0.06, 0.49, length(gl_PointCoord - 0.5)));
  vec3 tint = spectrumColor(palettePosition);
  pixel = vec4(tint * alpha, alpha);
}`

export function createPointHalo() {
  const surface = document.createElement('canvas')
  const gl = surface.getContext('webgl2', { alpha: true, antialias: false })
  if (!gl) throw new Error('点阵光环需要 WebGL2')
  const program = createProgram(gl, vertex, fragment)
  const motion = gl.getUniformLocation(program, 'motion')
  const pixels = gl.getUniformLocation(program, 'pixels')
  const angle = gl.getUniformLocation(program, 'paletteAngle')
  const tint = gpuPalette(gl, program)
  return {
    draw(diameter: number, seconds: number, bass: number, mid: number, high: number,
      color: string, gradient?: SpectrumGradient) {
      if (gl.isContextLost()) throw new Error('点阵光环的图形设备已断开')
      const size = Math.min(850, Math.max(8, Math.round(diameter)))
      if (surface.width !== size || surface.height !== size) surface.width = surface.height = size
      gl.viewport(0, 0, size, size)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.useProgram(program)
      gl.uniform4f(motion, seconds % 3600, bass, mid, high)
      gl.uniform1f(pixels, Math.max(1.36, size / 169))
      gl.uniform1f(angle, (gradient?.angle ?? 0) / 360)
      tint(color, gradient && { ...gradient, direction: 'horizontal' })
      gl.drawArrays(gl.POINTS, 0, 3840)
      return surface
    },
    dispose() {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}
