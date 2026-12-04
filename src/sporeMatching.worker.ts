/// <reference lib="webworker" />

import { DEFAULT_CANDIDATE_PREPROCESSING, matchSporePixels, MAX_PROCESSING_SIDE } from './sporeMatching'
import type { MatchingSettings, ReviewedRejection } from './sporeMatching'
import type { ReferenceFeatures } from './referenceFeatures'
import type { OrientedBox } from './boxGeometry'

type OpenCv = typeof import('@techstark/opencv-js')
type WorkerRequest = {
  image: ImageBitmap
  reference: ReferenceFeatures
  referenceBox: OrientedBox
  referenceBoxes?: OrientedBox[]
  tuning: MatchingSettings
  rejections?: ReviewedRejection[]
  confidenceShapeProfiles?: number[][]
}

declare const self: DedicatedWorkerGlobalScope & { cv: OpenCv | Promise<OpenCv> }

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { image, reference, referenceBox, referenceBoxes, tuning, rejections, confidenceShapeProfiles } = event.data
  let cv: OpenCv
  try {
    cv = await self.cv
    const scale = Math.min(1, MAX_PROCESSING_SIDE / Math.max(image.width, image.height))
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)))
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('Canvas is unavailable')
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
    const source = cv.matFromArray(canvas.height, canvas.width, cv.CV_8UC4, pixels.data)
    try {
      const result = matchSporePixels(cv, source, reference, referenceBox, scale, undefined, {
        ...DEFAULT_CANDIDATE_PREPROCESSING,
        tuning,
        referenceBoxes,
        rejections,
        confidenceShapeProfiles,
      })
      self.postMessage({ result })
    } finally {
      source.delete()
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Detection failed' })
  } finally {
    image.close()
  }
}
