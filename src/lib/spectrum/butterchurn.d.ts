declare module 'butterchurn' {
  interface Visualizer {
    loadPreset(preset: object, blendTime: number): void
    render(options: { elapsedTime: number; audioLevels: {
      timeByteArray: Uint8Array; timeByteArrayL: Uint8Array; timeByteArrayR: Uint8Array
    } }): void
    setRendererSize(width: number, height: number, options: object): void
  }
  export default {
    createVisualizer(context: AudioContext, canvas: HTMLCanvasElement, options: object): Visualizer
  }
}
