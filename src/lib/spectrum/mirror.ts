import { createProgram } from './gl'
import { gpuPalette, paletteShader, type SpectrumGradient } from './palette'

// Adapted from CAVA output/shaders/bar_spectrum.frag (MIT), Karl Stavestrand.
// Its frequency-indexed bar spacing and gradient now use distance from the
// horizontal midline and emit premultiplied alpha for wallpaper composition.
const vertex = `#version 300 es
out vec2 fragCoord;
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  fragCoord = corner;
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`

const fragment = `#version 300 es
precision highp float;
in vec2 fragCoord;
out vec4 fragColor;
uniform float bars[32];
uniform float peaks[32];
${paletteShader}
uniform vec2 resolution;
void main() {
  float x = fragCoord.x * 32.0;
  int bar = min(31, int(x));
  float y = abs(fragCoord.y * 2.0 - 1.0);
  float height = bars[bar] * 0.95;
  float edge = abs(fract(x) - 0.5);
  float barWidth = 0.31 - 0.13 * smoothstep(height - 0.028, height, y);
  float side = 1.0 - smoothstep(barWidth, barWidth + 32.0 / resolution.x, edge);
  float fill = side * (1.0 - smoothstep(height - 0.004, height + 3.0 / resolution.y, y));
  float line = side * (1.0 - smoothstep(0.008, 0.024, abs(y - peaks[bar] * 0.95)));
  float halo = exp(-21.0 * max(0.0, edge - barWidth) - 27.0 * max(0.0, y - height));
  float alpha = max(fill * 0.9, line * 0.42) + halo * 0.12 * (1.0 - fill);
  alpha *= smoothstep(0.0, 0.045, bars[bar] + peaks[bar] * 0.22);
  vec3 tint = spectrumColor(fragCoord);
  vec3 base = mix(tint * 0.64, tint * 0.68 + vec3(0.30), smoothstep(0.1, 0.9, y));
  fragColor = vec4(base * alpha, alpha);
}`

export function createMirror(gl: WebGL2RenderingContext) {
  const program = createProgram(gl, vertex, fragment)
  const levels = gl.getUniformLocation(program, 'bars[0]')
  const peakLevels = gl.getUniformLocation(program, 'peaks[0]')
  const tint = gpuPalette(gl, program)
  const resolution = gl.getUniformLocation(program, 'resolution')
  const peaks = new Float32Array(32)
  return (bands: number[], dt: number, color: string, gradient?: SpectrumGradient) => {
    for (let i = 0; i < peaks.length; i++) peaks[i] = Math.max(bands[i], peaks[i] - dt * 0.75)
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
    gl.useProgram(program)
    gl.uniform1fv(levels, bands)
    gl.uniform1fv(peakLevels, peaks)
    tint(color, gradient)
    gl.uniform2f(resolution, gl.drawingBufferWidth, gl.drawingBufferHeight)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}
