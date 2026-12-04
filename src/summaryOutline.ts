import { longAxisFirst, type OrientedBox } from './boxGeometry'
import type { Measurement, Point } from './measurementCsv'
import { buildShapeTemplate } from './outlineShape'
import { extractReferenceFeatures, learnedReferenceBoxes } from './referenceFeatures'

export function measurementOutlineKey(measurements: readonly Measurement[]) {
  return JSON.stringify(measurements.flatMap((measurement) => {
    if (measurement.kind !== 'box') return []
    const box = longAxisFirst(measurement.rect)
    return [[box.centerX, box.centerY, box.width, box.height, box.angle]]
  }))
}

export function outlineCacheKey(box: OrientedBox, smoothing: number, sensitivity: number) {
  const normalized = longAxisFirst(box)
  return JSON.stringify([normalized.centerX, normalized.centerY, normalized.width, normalized.height, normalized.angle, smoothing, sensitivity])
}

export function cacheOutline(cache: Map<string, Point[]>, key: string, outline: Point[]) {
  cache.delete(key)
  cache.set(key, outline)
  if (cache.size > 64) cache.delete(cache.keys().next().value!)
}

export async function buildAcceptedOutline(
  image: HTMLImageElement,
  boxes: readonly OrientedBox[],
  smoothing: number,
  sensitivity: number,
  cache: Map<string, Point[]>,
  isCurrent: () => boolean,
): Promise<Point[] | null | undefined> {
  if (!boxes.length) return null
  const outlines: Point[][] = []
  for (const box of learnedReferenceBoxes(boxes).sampleRects) {
    if (!isCurrent()) return undefined
    const key = outlineCacheKey(box, smoothing, sensitivity)
    let outline = cache.get(key)
    if (!outline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (!isCurrent()) return undefined
      const features = await extractReferenceFeatures(image, box, smoothing, sensitivity)
      if (!isCurrent()) return undefined
      outline = features.outline
      cacheOutline(cache, key, outline)
    }
    outlines.push(outline)
  }
  if (!isCurrent()) return undefined
  return buildShapeTemplate(outlines)?.points ?? null
}
