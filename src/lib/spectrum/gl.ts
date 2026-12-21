export function createProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string) {
  const program = gl.createProgram()!
  for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const error = gl.getShaderInfoLog(shader)
      gl.deleteShader(shader)
      gl.deleteProgram(program)
      throw new Error(error || '无法编译声音效果')
    }
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const error = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(error || '无法链接声音效果')
  }
  return program
}

export function rgb(color: string): [number, number, number] {
  if (color.startsWith('#')) {
    const value = parseInt(color.slice(1), 16)
    return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
  }
  const parts = color.match(/[\d.]+/g)?.map(Number)
  return parts?.length === 3 ? [parts[0] / 255, parts[1] / 255, parts[2] / 255] : [0.55, 0.84, 1]
}
