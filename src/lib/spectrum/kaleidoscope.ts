import butterchurn from 'butterchurn'
import { motionRange, responseLevel } from './audio'

// Kaleido Bloom, adapted from Audiofilus (MIT), Copyright 2026 Juan Villacorta.
// Retains the feedback, orbiting hexagon instances and central feedback lens.
// Equations are bundled functions so the preset works with the local CSP.
type Equations = Record<string, number>
const identity = (state: Equations) => state

function preset(range: () => number) {
  return {
    baseVals: {
      gammaadj: 1.2, decay: 0.95, echo_zoom: 1, echo_alpha: 0.5, echo_orient: 3,
      zoom: 0.985, rot: 0.01, warp: 0.10, wrap: 0, wave_mode: 1, wave_a: 0.32,
      wave_scale: 0.8, bmotionvectorson: 0
    },
    shapes: [{
      baseVals: {
        enabled: 1, sides: 6, num_inst: 6, thickoutline: 1, rad: 0.06,
        a: 0.42, r2: 0.2, g2: 0.1, b2: 0.8, a2: 0, border_a: 0.25
      },
      init_eqs: identity,
      frame_eqs(a: Equations) {
        const angle = a.instance / 6 * 6.2832 + a.time * 0.5
        const orbit = 0.22 + 0.05 * range() * Math.max(-1, Math.min(1, a.q3))
        a.x = 0.5 + orbit * Math.cos(angle) * a.aspecty
        a.y = 0.5 + orbit * Math.sin(angle)
        a.rad = 0.04 + 0.04 * range() * Math.min(2, a.bass_att)
        a.ang = -angle * 2
        a.r = a.q1
        a.g = 0.25 * a.q2
        a.b = 1 - a.q1 * 0.6
        return a
      }
    }, {
      baseVals: {
        enabled: 1, sides: 24, textured: 1, num_inst: 1, rad: 0.2, tex_zoom: 1.60,
        r: 1, g: 1, b: 1, a: 0.40, r2: 1, g2: 1, b2: 1, a2: 0, border_a: 0
      },
      init_eqs: identity,
      frame_eqs(a: Equations) {
        a.tex_ang = a.time * 0.2
        a.rad = 0.18 + 0.03 * Math.sin(a.time * 0.9)
        return a
      }
    }, { baseVals: { enabled: 0 } }, { baseVals: { enabled: 0 } }],
    waves: [],
    init_eqs(a: Equations) { a.q3 = 0; return a },
    frame_eqs(a: Equations) {
      a.q1 = 0.6 + 0.4 * Math.sin(a.time * 0.31)
      a.q2 = 0.4 + 0.4 * Math.sin(a.time * 0.47 + 2)
      a.q3 = a.mid_att - 1
      a.rot = 0.01 + 0.02 * Math.sin(a.time * 0.13)
      a.wave_r = a.q1
      a.wave_g = a.q2
      return a
    },
    pixel_eqs: '',
    warp: `shader_body {
      vec2 p = uv_orig - 0.5;
      p.x *= aspect.x / aspect.y;
      float r = length(p);
      float a = atan(p.y,p.x);
      float kick = clamp((bass - 0.86) * 0.17, 0.0, 0.19);
      float midGlow = clamp(mid * 0.12, 0.0, 0.3);
      float high = clamp(treb * 0.09, 0.0, 0.24);
      float petal = 0.15 + kick + 0.065*cos(a*6.0-time*0.6) + 0.023*cos(a*12.0+time);
      float filament = exp(-88.0 * abs(r - petal));
      float echo = exp(-53.0 * abs(r - petal * 0.67 - 0.032*sin(a*18.0+time)));
      float flares = pow(0.5+0.5*cos(a*18.0+1.1*time), 10.0);
      float haze = exp(-19.0 * abs(r-petal)) * (0.2 + midGlow);
      vec3 cool = vec3(0.05, 0.67, 1.0);
      vec3 plum = vec3(0.70, 0.13, 0.84);
      vec3 amber = vec3(1.0, 0.49, 0.14);
      vec3 tint = mix(cool, plum, 0.5+0.5*cos(a*6.0-time*0.24+r*16.0));
      vec3 light = tint * (filament*0.32+echo*0.13+haze*0.14);
      light += amber * (filament*flares*0.25+echo*high*0.38);
      ret = texture(sampler_main, uv).rgb*decay + light;
      ret = min(ret, vec3(0.86));
    }`,
    comp: `shader_body {
      vec2 p = uv_orig-0.5;
      p.x *= aspect.x / aspect.y;
      float r = length(p);
      float a = atan(p.y,p.x)+time*0.105+r*0.38;
      float segment = 1.04719755;
      float folded = abs(mod(a+segment*0.5,segment)-segment*0.5);
      vec2 q = r*vec2(cos(folded),sin(folded));
      q.x *= aspect.y / aspect.x;
      vec3 value = texture(sampler_main, q+0.5).rgb;
      float vignette = 1.0-smoothstep(0.32,0.82,r);
      ret = value * vignette + vec3(0.015, 0.010, 0.034) +
        vec3(0.034,0.021,0.080)*exp(-8.0*r);
    }`
  }
}

export function createKaleidoscope(canvas: HTMLCanvasElement) {
  const context = new AudioContext()
  const engine = butterchurn.createVisualizer(context, canvas, {
    width: canvas.width, height: canvas.height, pixelRatio: 1, textureRatio: 1,
    meshWidth: 32, meshHeight: 24
  })
  // The engine receives externally captured samples, so its AudioContext stays suspended.
  let range = 1
  engine.loadPreset(preset(() => range), 0)
  const left = new Uint8Array(1024)
  const right = new Uint8Array(1024)
  const mono = new Uint8Array(1024)

  return {
    draw(waveform: string | null | undefined, dt: number, sensitivity: number) {
      range = motionRange(sensitivity)
      const raw = waveform ? atob(waveform) : ''
      for (let i = 0; i < left.length; i++) {
        const l = raw.length === 2048 ? raw.charCodeAt(i) : 128
        const r = raw.length === 2048 ? raw.charCodeAt(i + 1024) : 128
        left[i] = 128 + Math.sign(l - 128) * 127 * responseLevel(Math.abs(l - 128) / 127, sensitivity)
        right[i] = 128 + Math.sign(r - 128) * 127 * responseLevel(Math.abs(r - 128) / 127, sensitivity)
        mono[i] = (left[i] + right[i]) / 2
      }
      engine.render({ elapsedTime: dt, audioLevels: { timeByteArray: mono, timeByteArrayL: left, timeByteArrayR: right } })
    },
    resize() { engine.setRendererSize(canvas.width, canvas.height, { pixelRatio: 1 }) },
    dispose() { void context.close().catch(() => {}) }
  }
}
