// Generation protects the visible image from a decode of an older wallpaper.
export function createSpectrumBackground(ready: (image: ImageBitmap | undefined) => void) {
  let image: ImageBitmap | undefined
  let version = 0
  async function update(bytes: ArrayBuffer | null, accept: () => boolean = () => true) {
    const request = ++version
    let decoded: ImageBitmap | undefined
    if (bytes) {
      try { decoded = await createImageBitmap(new Blob([bytes])) } catch { /* show the scene's fallback */ }
    }
    if (request !== version || !accept()) {
      decoded?.close()
      return
    }
    const previous = image
    image = decoded
    ready(image)
    previous?.close()
  }
  return {
    update,
    dispose() {
      version++
      image?.close()
      image = undefined
    }
  }
}
