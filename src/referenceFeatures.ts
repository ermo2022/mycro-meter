import { longAxisFirst, type GeometryPoint, type OrientedBox } from './boxGeometry'
import { loadOpenCv } from './objectDetection'

type OpenCv = typeof import('@techstark/opencv-js')
export type CvMat = InstanceType<OpenCv['Mat']>
export type SporePolarity = 'dark' | 'bright'

export type ReferenceFeatures = {
  width: number
  height: number
  q: number
  /** Solid spore area in source-image pixels². */
  area: number
  /** 256-bin grayscale histogram of the blurred box, normalised to sum to 1. */
  histogram: number[]
  /** Spore outline in source-image pixel coordinates. */
  outline: GeometryPoint[]
  /** All reviewed spore outlines used to build a learned reference. */
  sampleOutlines?: GeometryPoint[][]
  polarity: SporePolarity
}

export type PatchFeatures = { histogram: number[]; area: number; outline: GeometryPoint[]; polarity: SporePolarity }
export const LEARNED_REFERENCE_MINIMUM = 1

function median(values: number[]) {
  const sorted = [...values].sort((first, second) => first - second)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export function learnedReferenceBoxes(boxes: readonly OrientedBox[], maximumSamples = 12) {
  if (!boxes.length) throw new Error('At least one spore is required for a learned reference')
  const normalized = boxes.map(longAxisFirst)
  const width = median(normalized.map((box) => box.width))
  const height = median(normalized.map((box) => box.height))
  const ranked = [...normalized].sort((first, second) => {
    const score = (box: OrientedBox) =>
      Math.abs(Math.log(box.width / width)) + Math.abs(Math.log(box.height / height))
    return score(first) - score(second)
  })
  return {
    knownRects: normalized,
    sampleRects: ranked.slice(0, maximumSamples),
    rect: { ...ranked[0], width, height },
  }
}

export function learnReferenceFeatures(samples: readonly ReferenceFeatures[]): ReferenceFeatures {
  if (!samples.length) throw new Error('At least one spore is required for a learned reference')
  const darkCount = samples.filter((sample) => sample.polarity === 'dark').length
  const polarity: SporePolarity = darkCount * 2 >= samples.length ? 'dark' : 'bright'
  const appearanceSamples = samples.filter((sample) => sample.polarity === polarity)
  const histogram = new Array<number>(256).fill(0)
  for (const sample of appearanceSamples) {
    for (let bin = 0; bin < histogram.length; bin += 1) histogram[bin] += sample.histogram[bin] ?? 0
  }
  const total = histogram.reduce((sum, value) => sum + value, 0)
  for (let bin = 0; bin < histogram.length; bin += 1) histogram[bin] /= total || 1
  const width = median(samples.map((sample) => sample.width))
  const height = median(samples.map((sample) => sample.height))
  const q = width / height
  const area = median(samples.map((sample) => sample.area))
  const outlinedSamples = samples.filter((sample) => sample.outline.length >= 3)
  const representative = (outlinedSamples.length ? outlinedSamples : samples).reduce((closest, sample) =>
    Math.abs(Math.log(sample.width / width)) + Math.abs(Math.log(sample.height / height))
      < Math.abs(Math.log(closest.width / width)) + Math.abs(Math.log(closest.height / height))
      ? sample
      : closest)
  return {
    width,
    height,
    q,
    area,
    histogram,
    outline: representative.outline,
    sampleOutlines: samples.map((sample) => sample.outline),
    polarity,
  }
}

/** Samples an upright patch of `rect` (continuous pixel coordinates) from a single-channel image. */
export function extractPatch(cv: OpenCv, gray: CvMat, rect: OrientedBox): CvMat {
  const width = Math.max(1, Math.round(rect.width))
  const height = Math.max(1, Math.round(rect.height))
  const radians = rect.angle * Math.PI / 180
  const cosine = Math.cos(radians)
  const sine = Math.sin(radians)
  const offsetX = 0.5 - width / 2
  const offsetY = 0.5 - height / 2
  const transform = cv.matFromArray(2, 3, cv.CV_64F, [
    cosine, -sine, rect.centerX - 0.5 + offsetX * cosine - offsetY * sine,
    sine, cosine, rect.centerY - 0.5 + offsetX * sine + offsetY * cosine,
  ])
  const patch = new cv.Mat()
  try {
    cv.warpAffine(gray, patch, transform, new cv.Size(width, height), cv.INTER_LINEAR + cv.WARP_INVERSE_MAP, cv.BORDER_REPLICATE)
  } finally {
    transform.delete()
  }
  return patch
}

export function analyzeReferencePatch(cv: OpenCv, gray: CvMat, smoothingSigma?: number): PatchFeatures {
  const blurred = new cv.Mat()
  const body = new cv.Mat()
  const binary = new cv.Mat()
  const contours = new cv.MatVector()
  const hierarchy = new cv.Mat()
  try {
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0, 0, cv.BORDER_REPLICATE)

    const images = new cv.MatVector()
    const mask = new cv.Mat()
    const nativeHistogram = new cv.Mat()
    let histogram: number[]
    try {
      images.push_back(blurred)
      cv.calcHist(images, [0], mask, nativeHistogram, [256], [0, 256])
      cv.normalize(nativeHistogram, nativeHistogram, 1, 0, cv.NORM_L1)
      histogram = Array.from(nativeHistogram.data32F)
    } finally {
      images.delete()
      mask.delete()
      nativeHistogram.delete()
    }

    if (smoothingSigma === 0) gray.copyTo(body)
    else if (smoothingSigma !== undefined) cv.GaussianBlur(gray, body, new cv.Size(0, 0), Math.max(0.1, smoothingSigma), Math.max(0.1, smoothingSigma), cv.BORDER_REPLICATE)
    else blurred.copyTo(body)
    cv.threshold(body, binary, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU)
    // The class that dominates the box border is background, so this works for dark and bright spores.
    let borderForeground = 0
    let borderTotal = 0
    for (let y = 0; y < binary.rows; y += 1) {
      for (let x = 0; x < binary.cols; x += 1) {
        if (y > 0 && y < binary.rows - 1 && x > 0 && x < binary.cols - 1) continue
        borderTotal += 1
        if (binary.data[y * binary.cols + x]) borderForeground += 1
      }
    }
    if (borderForeground * 2 > borderTotal) cv.bitwise_not(binary, binary)
    const polarity: SporePolarity = borderForeground * 2 > borderTotal ? 'dark' : 'bright'

    cv.findContours(binary, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
    const center = new cv.Point(binary.cols / 2, binary.rows / 2)
    let bestIndex = -1
    let bestArea = -1
    let bestContainsCenter = false
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index)
      try {
        const containsCenter = cv.pointPolygonTest(contour, center, false) >= 0
        const area = cv.contourArea(contour)
        if ((containsCenter && !bestContainsCenter) || (containsCenter === bestContainsCenter && area > bestArea)) {
          bestIndex = index
          bestArea = area
          bestContainsCenter = containsCenter
        }
      } finally {
        contour.delete()
      }
    }
    if (bestIndex < 0) return { histogram, area: 0, outline: [], polarity }

    // Spores are always solid: the outer contour area ignores refraction holes, and matches how candidates are measured.
    const contour = contours.get(bestIndex)
    const outline: GeometryPoint[] = []
    for (let index = 0; index < contour.data32S.length; index += 2) outline.push({ x: contour.data32S[index], y: contour.data32S[index + 1] })
    contour.delete()
    return { histogram, area: bestArea, outline, polarity }
  } finally {
    blurred.delete()
    body.delete()
    binary.delete()
    contours.delete()
    hierarchy.delete()
  }
}

export function analyzeReferenceContext(cv: OpenCv, gray: CvMat, width: number, height: number, padding: number, smoothingSigma?: number, sensitivity = 5): PatchFeatures {
  const tight = gray.roi(new cv.Rect(padding, padding, width, height))
  let original: PatchFeatures
  try {
    original = analyzeReferencePatch(cv, tight, smoothingSigma)
  } finally {
    tight.delete()
  }
  const body = new cv.Mat()
  const mask = new cv.Mat()
  const contours = new cv.MatVector()
  const hierarchy = new cv.Mat()
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3))
  let bestScore = -Infinity
  let bestPerimeterRatio = 0
  let best: Pick<PatchFeatures, 'area' | 'outline'> | undefined
  try {
    if (smoothingSigma === 0) gray.copyTo(body)
    else if (smoothingSigma !== undefined) cv.GaussianBlur(gray, body, new cv.Size(0, 0), Math.max(0.1, smoothingSigma), Math.max(0.1, smoothingSigma), cv.BORDER_REPLICATE)
    else cv.GaussianBlur(gray, body, new cv.Size(5, 5), 0, 0, cv.BORDER_REPLICATE)
    const center = new cv.Point(gray.cols / 2 - 0.5, gray.rows / 2 - 0.5)
    const blockSize = Math.max(11, 2 * Math.round(width) + 1)
    const otsu = cv.threshold(body, mask, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU)
    const considerContours = (edgeSupport?: CvMat, contourMask?: CvMat) => {
      for (let index = 0; index < contours.size(); index += 1) {
        const contour = contours.get(index)
        try {
          const bounds = cv.boundingRect(contour)
          if (bounds.x <= 0 || bounds.y <= 0 || bounds.x + bounds.width >= gray.cols || bounds.y + bounds.height >= gray.rows) continue
          if (cv.pointPolygonTest(contour, center, false) < 0) continue
          const widthRatio = bounds.width / width
          const heightRatio = bounds.height / height
          if (widthRatio < 0.8 || widthRatio > 1.3 || heightRatio < 0.8 || heightRatio > 1.3) continue
          const area = cv.contourArea(contour)
          if (area <= 0) continue
          const offset = Math.hypot((bounds.x + (bounds.width - 1) / 2 - center.x) / width, (bounds.y + (bounds.height - 1) / 2 - center.y) / height)
          const points = contour.data32S
          let length = 0
          for (let point = 0; point < points.length; point += 2) {
            const next = (point + 2) % points.length
            length += Math.hypot(points[next] - points[point], points[next + 1] - points[point + 1])
          }
          const perimeterRatio = length / (2 * (bounds.width + bounds.height))
          const score = -Math.abs(Math.log(widthRatio)) - Math.abs(Math.log(heightRatio)) - offset
            - 0.3 * Math.max(0, perimeterRatio - 1.15)
          if (score <= bestScore) continue
          if (edgeSupport && contourMask) {
            if (widthRatio > 1.15 || heightRatio > 1.15 || area < width * height * 0.3) continue
            contourMask.setTo(new cv.Scalar(0))
            cv.drawContours(contourMask, contours, index, new cv.Scalar(255), 1)
            const contourPixels = contourMask.data
            const supportPixels = edgeSupport.data
            let supported = 0
            let perimeter = 0
            for (let pixel = 0; pixel < contourPixels.length; pixel += 1) {
              if (!contourPixels[pixel]) continue
              perimeter += 1
              if (supportPixels[pixel]) supported += 1
            }
            if (!perimeter || supported / perimeter < 0.65) continue
          }
          bestScore = score
          bestPerimeterRatio = perimeterRatio
          const outline: GeometryPoint[] = []
          const outlinePoints = contour.data32S
          for (let point = 0; point < outlinePoints.length; point += 2) outline.push({ x: outlinePoints[point], y: outlinePoints[point + 1] })
          best = { area, outline }
        } finally {
          contour.delete()
        }
      }
    }
    for (const method of ['otsu-dark', 'otsu-bright', 'adaptive-dark', 'adaptive-bright', 'edges']) {
      if (method === 'edges') cv.Canny(body, mask, otsu * 0.5, otsu)
      else if (method.startsWith('adaptive')) cv.adaptiveThreshold(body, mask, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, method === 'adaptive-dark' ? cv.THRESH_BINARY_INV : cv.THRESH_BINARY, blockSize, method === 'adaptive-dark' ? 10 - sensitivity : sensitivity)
      else cv.threshold(body, mask, otsu, 255, method === 'otsu-dark' ? cv.THRESH_BINARY_INV : cv.THRESH_BINARY)
      cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kernel)
      cv.findContours(mask, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
      considerContours()
    }
    if ((!best || bestPerimeterRatio > 1.15) && otsu > 0) {
      const edges = new cv.Mat()
      const edgeSupport = new cv.Mat()
      const contourMask = cv.Mat.zeros(gray.rows, gray.cols, cv.CV_8UC1)
      const maxKernel = Math.min(7, 2 * Math.floor(Math.min(width, height) * 0.08) + 1)
      try {
        for (const factor of [0.25, 0.5, 0.75, 1, 1.25]) {
          const high = Math.min(255, otsu * factor)
          cv.Canny(body, edges, high * 0.5, high)
          cv.dilate(edges, edgeSupport, kernel)
          for (let size = 3; size <= maxKernel; size += 2) {
            const closingKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(size, size))
            try {
              cv.morphologyEx(edges, mask, cv.MORPH_CLOSE, closingKernel)
            } finally {
              closingKernel.delete()
            }
            cv.findContours(mask, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)
            considerContours(edgeSupport, contourMask)
          }
        }
      } finally {
        edges.delete()
        edgeSupport.delete()
        contourMask.delete()
      }
    }
    return best ? { ...original, ...best } : { ...original, outline: [] }
  } finally {
    body.delete()
    mask.delete()
    contours.delete()
    hierarchy.delete()
    kernel.delete()
  }
}

export async function extractReferenceFeatures(image: HTMLImageElement, rect: OrientedBox, smoothingPercent?: number, sensitivity = 5): Promise<ReferenceFeatures> {
  const cv = await loadOpenCv()
  const width = Math.max(1, Math.round(rect.width))
  const height = Math.max(1, Math.round(rect.height))
  const padding = Math.ceil(Math.max(4, Math.min(width, height) * 0.2))
  const radians = rect.angle * Math.PI / 180
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const contextCanvas = document.createElement('canvas')
  contextCanvas.width = width + 2 * padding
  contextCanvas.height = height + 2 * padding
  for (const target of [canvas, contextCanvas]) {
    const context = target.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('Canvas is unavailable')
    context.translate(target.width / 2, target.height / 2)
    context.rotate(-radians)
    context.translate(-rect.centerX, -rect.centerY)
    context.drawImage(image, 0, 0)
  }

  const rgba = cv.imread(canvas)
  const gray = new cv.Mat()
  const contextRgba = cv.imread(contextCanvas)
  const contextGray = new cv.Mat()
  let patch: PatchFeatures
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
    cv.cvtColor(contextRgba, contextGray, cv.COLOR_RGBA2GRAY)
    const sigma = smoothingPercent === undefined ? undefined : rect.height * smoothingPercent / 100
    const original = analyzeReferencePatch(cv, gray, sigma)
    patch = { ...analyzeReferenceContext(cv, contextGray, width, height, padding, sigma, sensitivity), histogram: original.histogram, polarity: original.polarity }
  } finally {
    rgba.delete()
    gray.delete()
    contextRgba.delete()
    contextGray.delete()
  }
  const cosine = Math.cos(radians)
  const sine = Math.sin(radians)
  return {
    width: rect.width,
    height: rect.height,
    q: rect.width / rect.height,
    area: patch.area,
    histogram: patch.histogram,
    polarity: patch.polarity,
    outline: patch.outline.map((point) => {
      const offsetX = point.x + 0.5 - contextCanvas.width / 2
      const offsetY = point.y + 0.5 - contextCanvas.height / 2
      return { x: rect.centerX + offsetX * cosine - offsetY * sine, y: rect.centerY + offsetX * sine + offsetY * cosine }
    }),
  }
}
