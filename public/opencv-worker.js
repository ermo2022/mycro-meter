self.onmessage = async ({ data: { openCvUrl, entryUrl, request } }) => {
  try {
    // OpenCV's UMD runtime requires a classic worker; the matching entry uses ES modules in Vite dev.
    importScripts(openCvUrl)
    await import(entryUrl)
    self.dispatchEvent(new MessageEvent('message', { data: request }))
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Detection worker failed' })
    request.image.close()
  }
}
