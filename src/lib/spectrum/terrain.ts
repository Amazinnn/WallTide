import { createProgram } from './gl'
import { gpuPalette, paletteShader, type SpectrumGradient } from './palette'

// Adapted from Chrome Music Lab Spectrogram, sonogram-vertex.shader and
// sonogram-fragment.shader, Copyright 2016 Google Inc., Apache-2.0.
// Replaces the camera/MVP with a fixed overlay view and the Web Audio texture
// with a rolling history of the project's log-spaced WASAPI frequency bands.
const depth = 64
const vertex = `#version 300 es
precision highp float;
in vec2 grid;
uniform sampler2D vertexFrequencyData;
uniform float vertexYOffset;
uniform float progress;
out vec2 texCoord;
out float amplitude;
void main() {
  float age = clamp(grid.y + progress / 63.0, 0.0, 1.0);
  float y = (vertexYOffset + 0.5 - grid.y * 63.0) / 64.0;
  vec4 sampleValue = texture(vertexFrequencyData, vec2(mix(0.5, 31.5, grid.x) / 32.0, y));
  float scale = 1.0 / (1.0 + age * 2.2);
  vec2 newPosition = vec2((grid.x * 2.0 - 1.0) * 0.96 * scale + age * 0.46,
    -0.77 + (1.0 - scale) * 1.74 + sampleValue.r * (0.87 * scale));
  gl_Position = vec4(newPosition, 0.0, 1.0);
  texCoord = vec2(grid.x, age);
  amplitude = sampleValue.r;
}`
const fragment = `#version 300 es
precision highp float;
in vec2 texCoord;
in float amplitude;
${paletteShader}
out vec4 fragColor;
void main() {
  float fade = pow(cos(texCoord.y * 1.5707963), 0.75);
  float rows = texCoord.y * 63.0;
  float trace = 1.0 - smoothstep(0.0, max(0.10, fwidth(rows) * 0.85), abs(fract(rows + 0.5) - 0.5));
  float alpha = fade * (0.20 + amplitude * 0.52 + trace * 0.18);
  vec3 colorAtPoint = spectrumColor(vec2(texCoord.x, 1.0 - texCoord.y));
  vec3 tint = mix(colorAtPoint * 0.30, colorAtPoint * 0.67 + vec3(0.32), clamp(amplitude * 0.90 + trace * 0.35, 0.0, 1.0));
  fragColor = vec4(tint * alpha, alpha);
}`

export function createTerrain(gl: WebGL2RenderingContext) {
  const program = createProgram(gl, vertex, fragment)
  const vertices: number[] = []
  for (let y = depth - 1; y > 0; y--) {
    for (let x = 0; x < 31; x++) {
      const a = x / 31, b = (x + 1) / 31, c = y / (depth - 1), d = (y - 1) / (depth - 1)
      vertices.push(a, c, b, c, a, d, b, c, b, d, a, d)
    }
  }
  const geometry = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, geometry)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW)
  const map = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, map)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 32, depth, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(32 * depth))
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT)
  const grid = gl.getAttribLocation(program, 'grid')
  const offset = gl.getUniformLocation(program, 'vertexYOffset')
  const progress = gl.getUniformLocation(program, 'progress')
  const tint = gpuPalette(gl, program)
  const sampler = gl.getUniformLocation(program, 'vertexFrequencyData')
  const row = new Uint8Array(32)
  let head = 0
  let elapsed = 1 / 30

  return (bands: number[], dt: number, color: string, gradient?: SpectrumGradient) => {
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(program)
    gl.bindBuffer(gl.ARRAY_BUFFER, geometry)
    gl.enableVertexAttribArray(grid)
    gl.vertexAttribPointer(grid, 2, gl.FLOAT, false, 0, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, map)
    elapsed += dt
    if (elapsed >= 1 / 30) {
      for (let i = 0; i < row.length; i++) row[i] = Math.round(bands[i] * 255)
      while (elapsed >= 1 / 30) {
        head = (head + 1) % depth
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, head, 32, 1, gl.RED, gl.UNSIGNED_BYTE, row)
        elapsed -= 1 / 30
      }
    }
    gl.uniform1i(sampler, 0)
    tint(color, gradient)
    gl.uniform1f(offset, head)
    gl.uniform1f(progress, elapsed * 30)
    gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 2)
  }
}
