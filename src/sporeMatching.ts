import { boxCorners, longAxisFirst, normalizeBoxAngle, type GeometryPoint, type OrientedBox } from './boxGeometry'
import { loadOpenCv } from './objectDetection'
import { buildShapeTemplate, combineShapeProfiles, fitShapeTemplate, isShapeFitAccepted, normalizedShapeProfile, searchShapeEdges, shapeProfileSimilarity, type ShapeFit } from './outlineShape'
import { analyzeReferencePatch, extractPatch, type CvMat, type ReferenceFeatures } from './referenceFeatures'
import { compactHistogram } from './detectionConfidence'

type OpenCv = typeof import('@techstark/opencv-js')
type RotatedRect = ReturnType<OpenCv['minAreaRect']>

export type RejectionSimilarity = { positiveDistance: number; negativeDistance: number }
export type ReviewedRejection = { box: OrientedBox; features: ReferenceFeatures }
export type SporeMatch = OrientedBox & { id: string; area: number; q: number; distance: number; relativeDistance?: number; appearanceHistogram: number[]; shapeSimilarity?: number; source: 'direct' | 'watershed'; outline: GeometryPoint[]; recovery?: 'contrast' | 'rim' | 'relaxed' | 'shape'; rejectionSimilarity?: RejectionSimilarity }
export type PipelineName = 'Gaussian adaptive' | 'Bilateral sensitive' | 'NL-means adaptive' | 'Edge outlines'
export type PipelineDiagnostics = {
  name: PipelineName
  generated: number
  frameRejected: number
  areaRejected: number
  geometryRejected: number
  appearanceRejected: number
  shapeRejected: number
  splitRejected: number
  votingGroups: number
}
export type VoteDiagnostic = {
  box: OrientedBox
  pipelines: PipelineName[]
  outcome: 'accepted' | 'tentative' | 'rejected'
}
export type MatchingDiagnostics = { pipelines: PipelineDiagnostics[]; groups: VoteDiagnostic[]; minVotes: number }
export type SporeMatchResult = { matches: SporeMatch[]; candidates: number; directCandidates: number; clusterCandidates: number; rejectedOutlines: GeometryPoint[][]; diagnostics?: MatchingDiagnostics }
export type MatchingSettings = { smoothing: number; sensitivity: number; sizeTolerance: number; relativeContrast?: boolean; recoverIncompleteRims?: boolean; completeFromShape?: boolean; multiPipeline?: boolean; minVotes?: number }
export const DEFAULT_MATCHING_SETTINGS: MatchingSettings = { smoothing: 2, sensitivity: 5, sizeTolerance: 45, relativeContrast: true, recoverIncompleteRims: true, completeFromShape: true, multiPipeline: false, minVotes: 2 }
export type MatchLimits = { minArea: number; maxArea: number; maxDistance: number; qTolerance: number }
export type MatchTrace = {
  stage: 'generated' | 'framePassed' | 'areaPassed' | 'geometry' | 'segmentAreaPassed' | 'evaluated' | 'rejected'
  source: SporeMatch['source']
  box: OrientedBox
  areaRatio: number
  reason?: string
  distance?: number
  relativeDistance?: number
  histogramPassed?: boolean
  qPassed?: boolean
  pipeline?: PipelineName
}
export type MatchObserver = (event: MatchTrace, contour: CvMat) => void
export type CandidatePreprocessing = {
  mask?: 'combined' | 'edges' | 'adaptive'
  correctIllumination?: boolean
  tuning?: MatchingSettings
  referenceBoxes?: OrientedBox[]
  rejections?: readonly ReviewedRejection[]
  confidenceShapeProfiles?: readonly number[][]
}
export const DEFAULT_CANDIDATE_PREPROCESSING: CandidatePreprocessing = { mask: 'adaptive', correctIllumination: true }

export const DIRECT_LIMITS: MatchLimits = { minArea: 0.7, maxArea: 1.3, maxDistance: 0.3, qTolerance: 0.2 }
// Watershed and valley-split segments are held to tighter limits to avoid wishful matches.
export const WATERSHED_LIMITS: MatchLimits = { minArea: 0.8, maxArea: 1.2, maxDistance: 0.25, qTolerance: 0.15 }
const NOISE_AREA_RATIO = 0.6
const OVERSIZE_AREA_RATIO = 4
export const MAX_PROCESSING_SIDE = 3000
export const MAX_NL_MEANS_SIDE = 3000

export function bhattacharyyaDistance(cv: OpenCv, first: number[], second: number[]) {
  if (first.length !== second.length || first.length === 0) {
    throw new Error('Histograms must have the same non-zero length')
  }
  const firstMat = cv.matFromArray(1, first.length, cv.CV_32F, first)
  const secondMat = cv.matFromArray(1, second.length, cv.CV_32F, second)
  try {
    const distance = cv.compareHist(firstMat, secondMat, cv.HISTCMP_BHATTACHARYYA)
    return distance < 1e-7 ? 0 : distance
  } finally {
    firstMat.delete()
    secondMat.delete()
  }
}

export function appearanceSimilarityPercent(distance: number) {
  return Math.round((1 - Math.max(0, Math.min(1, distance))) * 100)
}

export function normalizeContrastHistogram(histogram: number[]) {
  const quantile = (probability: number) => {
    let sum = 0
    for (let bin = 0; bin < histogram.length; bin += 1) {
      sum += histogram[bin]
      if (sum >= probability) return bin
    }

    return histogram.length - 1
  }
  const low = quantile(0.05)
  const span = quantile(0.95) - low
  const normalized = new Array<number>(32).fill(0)
  for (let bin = 0; bin < histogram.length; bin += 1) {
    normalized[Math.max(0, Math.min(31, Math.round((bin - low) * 31 / Math.max(1, span))))] += histogram[bin]
  }
  return { histogram: normalized, span }
}

/** Keep different kinds of rejected debris as separate examples rather than averaging them together. */
export function rejectionProfileSimilarity(
  cv: OpenCv,
  candidate: Pick<ReferenceFeatures, 'width' | 'height' | 'histogram'>,
  positive: ReferenceFeatures,
  negatives: readonly ReferenceFeatures[],
): RejectionSimilarity | undefined {
  if (!negatives.length) return undefined
  const distanceTo = (sample: ReferenceFeatures) => {
    const geometry = Math.min(1, Math.abs(Math.log(candidate.width / sample.width)) + Math.abs(Math.log(candidate.height / sample.height)))
    return 0.75 * bhattacharyyaDistance(cv, candidate.histogram, sample.histogram) + 0.25 * geometry
  }
  const positiveDistance = distanceTo(positive)
  const negativeDistance = negatives.reduce((closest, sample) => Math.min(closest, distanceTo(sample)), Infinity)
  return negativeDistance < 0.3 && positiveDistance - negativeDistance >= 0.06
    ? { positiveDistance, negativeDistance } : undefined
}

export function rimBoundarySupport(cv: OpenCv, contour: CvMat, hull: CvMat, tolerance: number) {
  const points = hull.data32S
  let perimeter = 0
  let supported = 0
  for (let index = 0; index < points.length; index += 2) {
    const next = (index + 2) % points.length
    const length = Math.hypot(points[next] - points[index], points[next + 1] - points[index + 1])
    const samples = Math.max(1, Math.ceil(length / 2))
    for (let sample = 0; sample < samples; sample += 1) {
      const fraction = (sample + 0.5) / samples
      const point = new cv.Point(points[index] + (points[next] - points[index]) * fraction, points[index + 1] + (points[next + 1] - points[index + 1]) * fraction)
      perimeter += length / samples
      if (Math.abs(cv.pointPolygonTest(contour, point, true)) <= tolerance) supported += length / samples
    }
  }
  return supported / Math.max(1, perimeter)
}

export function boxIntersectionOverUnion(cv: OpenCv, first: OrientedBox, second: OrientedBox) {
  if (Math.hypot(first.centerX - second.centerX, first.centerY - second.centerY) > (Math.hypot(first.width, first.height) + Math.hypot(second.width, second.height)) / 2) return 0
  const polygon = (box: OrientedBox) => cv.matFromArray(4, 1, cv.CV_32FC2, boxCorners(box).flatMap((point) => [point.x, point.y]))
  const firstPolygon = polygon(first)
  const secondPolygon = polygon(second)
  const intersection = new cv.Mat()
  try {
    const area = Math.max(0, cv.intersectConvexConvex(firstPolygon, secondPolygon, intersection, true))
    return area / Math.max(1, first.width * first.height + second.width * second.height - area)
  } finally {
    firstPolygon.delete()
    secondPolygon.delete()
    intersection.delete()
  }
}

export function overlapsReviewedRejection(cv: OpenCv, box: OrientedBox, rejections: readonly ReviewedRejection[]) {
  return rejections.some((rejection) => boxIntersectionOverUnion(cv, box, rejection.box) >= 0.35)
}

export function areaGroup(area: number, referenceArea: number, limits: MatchLimits = DIRECT_LIMITS): 'reject' | 'direct' | 'cluster' {
  const ratio = area / referenceArea
  if (ratio < Math.min(NOISE_AREA_RATIO, limits.minArea) || ratio > OVERSIZE_AREA_RATIO) return 'reject'
  if (ratio > limits.maxArea) return 'cluster'
  return ratio >= limits.minArea ? 'direct' : 'reject'
}

export function isSporeMatch(q: number, distance: number, reference: Pick<ReferenceFeatures, 'q'>, limits: MatchLimits) {
  return distance < limits.maxDistance && Math.abs(q - reference.q) <= reference.q * limits.qTolerance
}

function polygonPerimeter(points: readonly GeometryPoint[]) {
  let length = 0
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length]
    length += Math.hypot(next.x - points[index].x, next.y - points[index].y)
  }
  return length
}

function rotatedRectBox(cv: OpenCv, rect: RotatedRect): OrientedBox {
  const [first, second, third] = cv.boxPoints(rect)
  const firstLength = Math.hypot(second.x - first.x, second.y - first.y)
  const secondLength = Math.hypot(third.x - second.x, third.y - second.y)
  const [start, end] = firstLength >= secondLength ? [first, second] : [second, third]
  return longAxisFirst({
    // OpenCV pixel centres are integers; app coordinates put them at +0.5.
    centerX: rect.center.x + 0.5,
    centerY: rect.center.y + 0.5,
    width: Math.max(firstLength, secondLength),
    height: Math.min(firstLength, secondLength),
    angle: normalizeBoxAngle(Math.atan2(end.y - start.y, end.x - start.x) * 180 / Math.PI),
  })
}

export function splitByConcavityValley(
  cv: OpenCv,
  binaryMask: CvMat,
  contour: CvMat,
  minDefectDepth: number,
  maxNeckWidth: number,
): CvMat[] {
  if (contour.rows < 5) return []

  const hullIndices = new cv.Mat()
  const defects = new cv.Mat()
  try {
    cv.convexHull(contour, hullIndices, false, false)
    if (hullIndices.rows < 3) return []

    cv.convexityDefects(contour, hullIndices, defects)
    if (defects.rows === 0) return []

    const valleys: Array<{ x: number; y: number }> = []
    const contourData = contour.data32S
    const defectData = defects.data32S

    for (let i = 0; i < defectData.length; i += 4) {
      const farthestIdx = defectData[i + 2]
      const depth = defectData[i + 3] / 256.0
      if (depth > minDefectDepth) {
        valleys.push({
          x: contourData[farthestIdx * 2],
          y: contourData[farthestIdx * 2 + 1],
        })
      }
    }

    if (valleys.length < 2) return []

    const bounds = cv.boundingRect(contour)
    const pad = 2
    const x0 = Math.max(0, bounds.x - pad)
    const y0 = Math.max(0, bounds.y - pad)
    const w = Math.min(binaryMask.cols - x0, bounds.width + pad * 2)
    const h = Math.min(binaryMask.rows - y0, bounds.height + pad * 2)

    const localMask = new cv.Mat(h, w, cv.CV_8UC1, new cv.Scalar(0))
    const singleVec = new cv.MatVector()
    const emptyHierarchy = new cv.Mat()
    const splitContours = new cv.MatVector()
    const segments: CvMat[] = []

    try {
      singleVec.push_back(contour)
      cv.drawContours(localMask, singleVec, 0, new cv.Scalar(255), cv.FILLED, cv.LINE_8, emptyHierarchy, 0, new cv.Point(-x0, -y0))

      let cutsMade = 0
      for (let i = 0; i < valleys.length; i += 1) {
        for (let j = i + 1; j < valleys.length; j += 1) {
          const dist = Math.hypot(valleys[i].x - valleys[j].x, valleys[i].y - valleys[j].y)
          if (dist < maxNeckWidth) {
            cv.line(
              localMask,
              new cv.Point(valleys[i].x - x0, valleys[i].y - y0),
              new cv.Point(valleys[j].x - x0, valleys[j].y - y0),
              new cv.Scalar(0),
              3,
              cv.LINE_8,
            )
            cutsMade += 1
          }
        }
      }

      if (cutsMade === 0) return []

      cv.findContours(localMask, splitContours, emptyHierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE, new cv.Point(x0, y0))
      if (splitContours.size() <= 1) return []

      for (let i = 0; i < splitContours.size(); i += 1) {
        segments.push(splitContours.get(i))
      }
      return segments
    } finally {
      localMask.delete()
      singleVec.delete()
      emptyHierarchy.delete()
      splitContours.delete()
    }
  } catch {
    return []
  } finally {
    hullIndices.delete()
    defects.delete()
  }
}

export function watershedSegments(cv: OpenCv, blurred: CvMat, contour: CvMat): CvMat[] {
  const bounds = cv.boundingRect(contour)
  const region = new cv.Rect(bounds.x, bounds.y, bounds.width, bounds.height)
  const single = new cv.MatVector()
  const emptyHierarchy = new cv.Mat()
  const mask = new cv.Mat(bounds.height, bounds.width, cv.CV_8UC1, new cv.Scalar(0))
  const distance = new cv.Mat()
  const sureForeground = new cv.Mat()
  const sureForeground8 = new cv.Mat()
  const markers = new cv.Mat()
  const view = blurred.roi(region)
  const color = new cv.Mat()
  const segments: CvMat[] = []
  try {
    single.push_back(contour)
    cv.drawContours(mask, single, 0, new cv.Scalar(255), cv.FILLED, cv.LINE_8, emptyHierarchy, 0, new cv.Point(-bounds.x, -bounds.y))
    cv.distanceTransform(mask, distance, cv.DIST_L2, 5)
    let peak = 0
    for (const value of distance.data32F) peak = Math.max(peak, value)
    cv.threshold(distance, sureForeground, peak * 0.5, 255, cv.THRESH_BINARY)
    sureForeground.convertTo(sureForeground8, cv.CV_8U)
    const labelCount = cv.connectedComponents(sureForeground8, markers, 8, cv.CV_32S)
    if (labelCount <= 2) return segments

    // Background outside the blob is 1, seeds are 2.., and the uncertain band is 0 for watershed to fill.
    const labels = markers.data32S
    for (let index = 0; index < labels.length; index += 1) {
      labels[index] = mask.data[index] ? (sureForeground8.data[index] ? labels[index] + 1 : 0) : 1
    }
    cv.cvtColor(view, color, cv.COLOR_GRAY2RGB)
    cv.watershed(color, markers)

    for (let label = 2; label <= labelCount; label += 1) {
      const segment = new cv.Mat(bounds.height, bounds.width, cv.CV_8UC1, new cv.Scalar(0))
      const segmentContours = new cv.MatVector()
      const segmentHierarchy = new cv.Mat()
      try {
        for (let index = 0; index < labels.length; index += 1) if (labels[index] === label) segment.data[index] = 255
        cv.findContours(segment, segmentContours, segmentHierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE, new cv.Point(bounds.x, bounds.y))
        let largest: CvMat | null = null
        let largestArea = 0
        for (let index = 0; index < segmentContours.size(); index += 1) {
          const candidate = segmentContours.get(index)
          const area = cv.contourArea(candidate)
          if (area > largestArea) {
            largest?.delete()
            largest = candidate
            largestArea = area
          } else {
            candidate.delete()
          }
        }
        if (largest) segments.push(largest)
      } finally {
        segment.delete()
        segmentContours.delete()
        segmentHierarchy.delete()
      }
    }
    return segments
  } finally {
    single.delete()
    emptyHierarchy.delete()
    mask.delete()
    distance.delete()
    sureForeground.delete()
    sureForeground8.delete()
    markers.delete()
    view.delete()
    color.delete()
  }
}

export function overlapsReference(box: OrientedBox, referenceBox: OrientedBox, scale: number) {
  const candidate = boxCorners({
    ...box,
    centerX: box.centerX / scale,
    centerY: box.centerY / scale,
    width: box.width / scale,
    height: box.height / scale,
  })
  const reference = boxCorners(referenceBox)
  for (const corners of [candidate, reference]) {
    for (let index = 0; index < 2; index += 1) {
      const start = corners[index]
      const end = corners[index + 1]
      const axisX = -(end.y - start.y)
      const axisY = end.x - start.x
      const candidateProjection = candidate.map((point) => point.x * axisX + point.y * axisY)
      const referenceProjection = reference.map((point) => point.x * axisX + point.y * axisY)
      if (Math.max(...candidateProjection) < Math.min(...referenceProjection)
        || Math.max(...referenceProjection) < Math.min(...candidateProjection)) return false
    }
  }
  return true
}

export async function findMatchingSpores(image: HTMLImageElement, reference: ReferenceFeatures, referenceBox: OrientedBox, tuning?: MatchingSettings): Promise<SporeMatchResult> {
  const cv = await loadOpenCv()
  const scale = Math.min(1, MAX_PROCESSING_SIDE / Math.max(image.naturalWidth, image.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas is unavailable')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)

  const source = cv.imread(canvas)
  try {
    return matchSporePixels(cv, source, reference, referenceBox, scale, undefined, { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning })
  } finally {
    source.delete()
  }
}

export function correctCandidateIllumination(cv: OpenCv, gray: CvMat, referenceWidth: number): CvMat {
  const sigma = Math.max(3, referenceWidth)
  const reduction = Math.min(1, 8 / sigma)
  const small = new cv.Mat()
  const smooth = new cv.Mat()
  const background = new cv.Mat()
  const floatGray = new cv.Mat()
  const floatBackground = new cv.Mat()
  const difference = new cv.Mat()
  const corrected = new cv.Mat()
  try {
    cv.resize(gray, small, new cv.Size(Math.max(1, Math.round(gray.cols * reduction)), Math.max(1, Math.round(gray.rows * reduction))), 0, 0, cv.INTER_AREA)
    cv.GaussianBlur(small, smooth, new cv.Size(0, 0), sigma * reduction, sigma * reduction, cv.BORDER_REPLICATE)
    cv.resize(smooth, background, new cv.Size(gray.cols, gray.rows), 0, 0, cv.INTER_LINEAR)
    gray.convertTo(floatGray, cv.CV_32F)
    background.convertTo(floatBackground, cv.CV_32F)
    cv.subtract(floatGray, floatBackground, difference)
    difference.convertTo(corrected, cv.CV_8U, 1, 128)
    return corrected
  } catch (error) {
    corrected.delete()
    throw error
  } finally {
    small.delete()
    smooth.delete()
    background.delete()
    floatGray.delete()
    floatBackground.delete()
    difference.delete()
  }
}

function fillAndOpenMask(cv: OpenCv, rawMask: CvMat, kernel: CvMat, applyOpen: boolean, maxFillArea?: number): CvMat {
  const closed = new cv.Mat()
  const filled = new cv.Mat(rawMask.rows, rawMask.cols, cv.CV_8UC1, new cv.Scalar(0))
  const contours = new cv.MatVector()
  const hierarchy = new cv.Mat()
  try {
    cv.morphologyEx(rawMask, closed, cv.MORPH_CLOSE, kernel)
    closed.copyTo(filled)
    cv.findContours(closed, contours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE)
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index)
      try {
        // Only fill interior holes of spore-sized blobs; skip giant enclosing loops (e.g. microscope eyepiece ring).
        if (maxFillArea === undefined || cv.contourArea(contour) <= maxFillArea) {
          cv.drawContours(filled, contours, index, new cv.Scalar(255), cv.FILLED)
        }
      } finally {
        contour.delete()
      }
    }
    if (applyOpen) {
      cv.morphologyEx(filled, filled, cv.MORPH_OPEN, kernel)
    }
    return filled
  } catch (error) {
    filled.delete()
    throw error
  } finally {
    closed.delete()
    contours.delete()
    hierarchy.delete()
  }
}

function fastNlMeansAtLimitedResolution(cv: OpenCv, source: CvMat, destination: CvMat) {
  const reduction = Math.min(1, MAX_NL_MEANS_SIDE / Math.max(source.cols, source.rows))
  if (reduction === 1) {
    cv.fastNlMeansDenoising(source, destination, 8, 7, 21)
    return
  }

  const small = new cv.Mat()
  const denoisedSmall = new cv.Mat()
  try {
    const width = Math.max(1, Math.round(source.cols * reduction))
    const height = Math.max(1, Math.round(source.rows * reduction))
    cv.resize(source, small, new cv.Size(width, height), 0, 0, cv.INTER_AREA)
    cv.fastNlMeansDenoising(small, denoisedSmall, 8, 7, 21)
    cv.resize(denoisedSmall, destination, new cv.Size(source.cols, source.rows), 0, 0, cv.INTER_LINEAR)
  } finally {
    small.delete()
    denoisedSmall.delete()
  }
}

function buildEnsembleMasks(cv: OpenCv, baseGray: CvMat, blurred: CvMat, edges: CvMat, reference: ReferenceFeatures, scale: number, sensitivity = 5): CvMat[] {
  const polarityFlag = reference.polarity === 'dark' ? cv.THRESH_BINARY_INV : cv.THRESH_BINARY
  const adaptiveOffset = reference.polarity === 'dark' ? 10 - sensitivity : sensitivity
  const sensitiveOffset = reference.polarity === 'dark' ? adaptiveOffset - 2 : adaptiveOffset + 2
  const maxFillArea = reference.area * scale * scale * OVERSIZE_AREA_RATIO

  const bsLarge = Math.max(15, 2 * Math.round(reference.width * scale) + 1)
  const bsSmall = Math.max(11, 2 * Math.round(reference.width * scale * 0.65) + 1)
  const ellipse3 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3))

  const biSmoothed = new cv.Mat()
  const nlm8 = new cv.Mat()

  const raw1 = new cv.Mat()
  const raw2 = new cv.Mat()
  const raw3 = new cv.Mat()

  let mask1: CvMat | undefined
  let mask2: CvMat | undefined
  let mask3: CvMat | undefined
  let mask4: CvMat | undefined

  try {
    // Path 1: Primary Gaussian-smoothed adaptive threshold (matches browser baseline)
    cv.adaptiveThreshold(blurred, raw1, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, polarityFlag, bsLarge, adaptiveOffset)
    mask1 = fillAndOpenMask(cv, raw1, ellipse3, false, maxFillArea)

    // A smaller neighborhood and weaker contrast cutoff complement the primary path.
    cv.bilateralFilter(baseGray, biSmoothed, 9, 75, 75, cv.BORDER_DEFAULT)
    cv.adaptiveThreshold(biSmoothed, raw2, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, polarityFlag, bsSmall, sensitiveOffset)
    mask2 = fillAndOpenMask(cv, raw2, ellipse3, true, maxFillArea)

    // Limit NL-means' costly search area. The threshold result is returned at processing resolution.
    fastNlMeansAtLimitedResolution(cv, baseGray, nlm8)
    cv.adaptiveThreshold(nlm8, raw3, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, polarityFlag, bsSmall, sensitiveOffset)
    mask3 = fillAndOpenMask(cv, raw3, ellipse3, false, maxFillArea)

    // Polarity-independent boundaries can survive when intensity masks merge or fragment.
    mask4 = fillAndOpenMask(cv, edges, ellipse3, false, maxFillArea)

    return [mask1, mask2, mask3, mask4]
  } catch (error) {
    mask1?.delete()
    mask2?.delete()
    mask3?.delete()
    mask4?.delete()
    throw error
  } finally {
    ellipse3.delete()
    biSmoothed.delete()
    nlm8.delete()
    raw1.delete()
    raw2.delete()
    raw3.delete()
  }
}

export function matchSporePixels(cv: OpenCv, source: CvMat, reference: ReferenceFeatures, referenceBox: OrientedBox, scale = 1, observe?: MatchObserver, preprocessing: CandidatePreprocessing = {}): SporeMatchResult {
  const referenceArea = reference.area * scale * scale
  const tuning = preprocessing.tuning
  const dimensionTolerance = tuning ? Math.max(0, tuning.sizeTolerance / 100) : 1
  const referenceLongSide = Math.max(referenceBox.width, referenceBox.height) * scale
  const referenceShortSide = Math.min(referenceBox.width, referenceBox.height) * scale
  const minimumLongSide = referenceLongSide * Math.max(0.25, 1 - dimensionTolerance)
  const maximumLongSide = referenceLongSide * (1 + dimensionTolerance)
  const minimumShortSide = referenceShortSide * Math.max(0.25, 1 - dimensionTolerance)
  const maximumShortSide = referenceShortSide * (1 + dimensionTolerance)
  const maxFillArea = referenceArea * OVERSIZE_AREA_RATIO
  const useEnsemble = preprocessing.mask === 'adaptive' && tuning?.multiPipeline === true
  const relativeReference = tuning?.relativeContrast ? normalizeContrastHistogram(reference.histogram) : undefined
  const currentShapeProfile = normalizedShapeProfile(reference.outline)
  const referenceShapeProfile = currentShapeProfile
    ? combineShapeProfiles(currentShapeProfile, preprocessing.confidenceShapeProfiles ?? [])
    : undefined
  const directLimits = tuning ? {
    ...DIRECT_LIMITS,
    minArea: 1 - tuning.sizeTolerance / 100,
    maxArea: 1 + tuning.sizeTolerance / 100,
    ...(useEnsemble ? { maxDistance: 0.45, qTolerance: 0.4 } : {}),
  } : DIRECT_LIMITS
  const segmentLimits = tuning ? {
    ...WATERSHED_LIMITS,
    minArea: directLimits.minArea,
    maxArea: directLimits.maxArea,
    ...(useEnsemble ? { maxDistance: 0.4, qTolerance: 0.35 } : {}),
  } : WATERSHED_LIMITS
  const blockSize = Math.max(11, 2 * Math.round(reference.width * scale) + 1)
  const minVotes = useEnsemble ? Math.max(1, Math.min(4, tuning?.minVotes ?? 2)) : 1
  const diagnostics: MatchingDiagnostics | undefined = useEnsemble ? {
    minVotes,
    pipelines: (['Gaussian adaptive', 'Bilateral sensitive', 'NL-means adaptive', 'Edge outlines'] as const).map((name) => ({
      name, generated: 0, frameRejected: 0, areaRejected: 0, geometryRejected: 0,
      appearanceRejected: 0, shapeRejected: 0, splitRejected: 0, votingGroups: 0,
    })),
    groups: [],
  } : undefined
  let activePipeline: PipelineDiagnostics | undefined

  const gray = new cv.Mat()
  const blurred = new cv.Mat()
  const otsuBinary = new cv.Mat()
  const edges = new cv.Mat()
  const rawShapeEdges = new cv.Mat()
  const adaptive = new cv.Mat()
  const hierarchy = new cv.Mat()
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3))
  const matches: SporeMatch[] = []
  const rejectedOutlines: GeometryPoint[][] = []
  const pipelineMatches: SporeMatch[][] = []
  const negativeExamples = preprocessing.rejections?.map((rejection) => rejection.features) ?? []
  const overlapsKnownSpore = (box: OrientedBox) => overlapsReference(box, referenceBox, scale)
    || preprocessing.referenceBoxes?.some((knownBox) => overlapsReference(box, knownBox, scale)) === true
  let candidates = 0
  let directCandidates = 0
  let clusterCandidates = 0
  let corrected: CvMat | undefined
  let pipelineMasks: CvMat[] = []

  const outlineOf = (contour: CvMat) => {
    const outline: GeometryPoint[] = []
    for (let index = 0; index < contour.data32S.length; index += 2) {
      outline.push({ x: (contour.data32S[index] + 0.5) / scale, y: (contour.data32S[index + 1] + 0.5) / scale })
    }
    return outline
  }
  const rejectOutline = (contour: CvMat) => {
    if (rejectedOutlines.length < 500 && cv.contourArea(contour) >= referenceArea * 0.1) rejectedOutlines.push(outlineOf(contour))
  }

  const trace = (contour: CvMat, stage: MatchTrace['stage'], kind: SporeMatch['source'], details: Partial<MatchTrace> = {}) => {
    if (activePipeline) {
      if (stage === 'generated') activePipeline.generated += 1
      if (stage === 'rejected') {
        if (details.reason === 'frame') activePipeline.frameRejected += 1
        else if (details.reason?.startsWith('area')) activePipeline.areaRejected += 1
        else if (details.reason === 'histogram') activePipeline.appearanceRejected += 1
        else if (details.reason === 'aspectRatio') activePipeline.shapeRejected += 1
        else if (details.reason === 'zeroHeight' || details.reason === 'referenceOverlap' || details.reason === 'referenceDimensions' || details.reason === 'reviewedRejection') activePipeline.geometryRejected += 1
        else activePipeline.splitRejected += 1
      }
    }
    if (!observe) return
    const box = rotatedRectBox(cv, cv.minAreaRect(contour))
    observe({
      stage, source: kind,
      box: { ...box, centerX: box.centerX / scale, centerY: box.centerY / scale, width: box.width / scale, height: box.height / scale },
      areaRatio: cv.contourArea(contour) / referenceArea,
      ...(activePipeline ? { pipeline: activePipeline.name } : {}),
      ...details,
    }, contour)
  }

  const evaluateInto = (targetList: SporeMatch[], contour: CvMat, limits: MatchLimits, kind: SporeMatch['source'], recovery?: SporeMatch['recovery']) => {
    const box = rotatedRectBox(cv, cv.minAreaRect(contour))
    if (box.height <= 0 || overlapsKnownSpore(box)) {
      trace(contour, 'rejected', kind, { reason: box.height <= 0 ? 'zeroHeight' : 'referenceOverlap' })
      return false
    }
    if (box.width > maximumLongSide || box.height > maximumShortSide
      || box.width < minimumLongSide || box.height < minimumShortSide) {
      trace(contour, 'rejected', kind, { reason: 'referenceDimensions' })
      rejectOutline(contour)
      return false
    }
    const sourceBox = { ...box, centerX: box.centerX / scale, centerY: box.centerY / scale, width: box.width / scale, height: box.height / scale }
    if (overlapsReviewedRejection(cv, sourceBox, preprocessing.rejections ?? [])) {
      trace(contour, 'rejected', kind, { reason: 'reviewedRejection' })
      rejectOutline(contour)
      return false
    }
    if (recovery && (targetList.some((match) => boxIntersectionOverUnion(cv, sourceBox, match) >= 0.5) || matches.some((match) => boxIntersectionOverUnion(cv, sourceBox, match) >= 0.5))) return false
    const patch = extractPatch(cv, gray, box)
    let distance: number
    let relativeDistance: number | undefined
    let rejectionSimilarity: RejectionSimilarity | undefined
    let appearanceHistogram: number[]
    try {
      const histogram = analyzeReferencePatch(cv, patch).histogram
      appearanceHistogram = compactHistogram(histogram)
      rejectionSimilarity = rejectionProfileSimilarity(cv, { ...sourceBox, histogram }, reference, negativeExamples)
      distance = bhattacharyyaDistance(cv, histogram, reference.histogram)
      if (relativeReference && distance >= DIRECT_LIMITS.maxDistance) {
        const relative = normalizeContrastHistogram(histogram)
        if (relative.span >= Math.max(4, relativeReference.span * 0.3)) relativeDistance = bhattacharyyaDistance(cv, relative.histogram, relativeReference.histogram)
      }
    } finally {
      patch.delete()
    }
    const q = box.width / box.height
    const histogramPassed = distance < limits.maxDistance || (relativeDistance !== undefined && relativeDistance < limits.maxDistance)
    const strictHistogramPassed = distance < DIRECT_LIMITS.maxDistance || (relativeDistance !== undefined && relativeDistance < DIRECT_LIMITS.maxDistance)
    const strictShapePassed = Math.abs(q - reference.q) <= reference.q * DIRECT_LIMITS.qTolerance
    trace(contour, 'evaluated', kind, {
      distance, ...(relativeDistance === undefined ? {} : { relativeDistance }), histogramPassed,
      qPassed: Math.abs(q - reference.q) <= reference.q * limits.qTolerance,
    })
    if (!histogramPassed || Math.abs(q - reference.q) > reference.q * limits.qTolerance) {
      trace(contour, 'rejected', kind, { reason: !histogramPassed ? 'histogram' : 'aspectRatio' })
      rejectOutline(contour)
      return false
    }
    const outline = outlineOf(contour)
    const candidateShapeProfile = referenceShapeProfile ? normalizedShapeProfile(outline) : undefined
    targetList.push({
      centerX: box.centerX / scale,
      centerY: box.centerY / scale,
      width: box.width / scale,
      height: box.height / scale,
      angle: box.angle,
      area: cv.contourArea(contour) / (scale * scale),
      q,
      distance,
      appearanceHistogram,
      ...(referenceShapeProfile && candidateShapeProfile ? { shapeSimilarity: shapeProfileSimilarity(referenceShapeProfile, candidateShapeProfile) } : {}),
      ...(relativeDistance === undefined ? {} : { relativeDistance }),
      ...(rejectionSimilarity ? { rejectionSimilarity } : {}),
      source: kind,
      id: `match-${targetList.length + 1}`,
      outline,
      ...(recovery ? { recovery }
        : useEnsemble && (!strictHistogramPassed || !strictShapePassed) ? { recovery: 'relaxed' as const }
          : distance >= DIRECT_LIMITS.maxDistance ? { recovery: 'contrast' as const } : {}),
    })
    return true
  }

  const recoverRim = (contour: CvMat) => {
    if (!tuning?.recoverIncompleteRims || referenceArea <= 0 || cv.contourArea(contour) >= referenceArea * directLimits.minArea) return false
    const bounds = cv.boundingRect(contour)
    if (bounds.x <= 0 || bounds.y <= 0 || bounds.x + bounds.width >= source.cols || bounds.y + bounds.height >= source.rows) return false
    const box = rotatedRectBox(cv, cv.minAreaRect(contour))
    const q = box.width / box.height
    if (!Number.isFinite(q) || Math.abs(q - reference.q) > reference.q * directLimits.qTolerance || overlapsKnownSpore(box)) return false
    const hull = new cv.Mat()
    try {
      cv.convexHull(contour, hull)
      const estimatedArea = cv.contourArea(hull)
      if (estimatedArea < 50 * scale * scale || areaGroup(estimatedArea, referenceArea, directLimits) !== 'direct') return false
      if (rimBoundarySupport(cv, contour, hull, Math.max(2, reference.height * 0.04) * scale) < 0.7) return false
      if (!evaluateInto(matches, contour, directLimits, 'direct', 'rim')) return false
      candidates += 1
      directCandidates += 1
      return true
    } finally {
      hull.delete()
    }
  }

  try {
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY)
    if (preprocessing.correctIllumination) corrected = correctCandidateIllumination(cv, gray, reference.width * scale)
    const baseGray = corrected ?? gray

    if (tuning?.smoothing === 0) baseGray.copyTo(blurred)
    else if (tuning) {
      const sigma = Math.max(0.1, reference.height * scale * tuning.smoothing / 100)
      cv.GaussianBlur(baseGray, blurred, new cv.Size(0, 0), sigma, sigma, cv.BORDER_REPLICATE)
    } else cv.GaussianBlur(baseGray, blurred, new cv.Size(5, 5), 0, 0, cv.BORDER_REPLICATE)

    const otsu = cv.threshold(blurred, otsuBinary, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU)
    cv.Canny(blurred, edges, otsu * 0.5, otsu)
    if (tuning?.completeFromShape) edges.copyTo(rawShapeEdges)

    if (useEnsemble) {
      pipelineMasks = buildEnsembleMasks(cv, baseGray, blurred, edges, reference, scale, tuning?.sensitivity)
    } else {
      const singleMask = new cv.Mat()
      const adaptiveOffset = tuning ? (reference.polarity === 'dark' ? 10 - tuning.sensitivity : tuning.sensitivity) : 5
      cv.adaptiveThreshold(blurred, adaptive, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, reference.polarity === 'dark' ? cv.THRESH_BINARY_INV : cv.THRESH_BINARY, blockSize, adaptiveOffset)
      if (preprocessing.mask === 'edges') edges.copyTo(singleMask)
      else if (preprocessing.mask === 'adaptive') adaptive.copyTo(singleMask)
      else cv.bitwise_or(edges, adaptive, singleMask)
      cv.morphologyEx(singleMask, singleMask, cv.MORPH_CLOSE, kernel)
      pipelineMasks = [singleMask]
    }

    const minDefectDepth = Math.max(4, reference.height * scale * 0.14)
    const maxNeckWidth = Math.max(12, reference.height * scale * 0.85)

    for (let pathIdx = 0; pathIdx < pipelineMasks.length; pathIdx += 1) {
      activePipeline = diagnostics?.pipelines[pathIdx]
      const pathMask = pipelineMasks[pathIdx]
      const pathResults: SporeMatch[] = []
      const filled = new cv.Mat(source.rows, source.cols, cv.CV_8UC1, new cv.Scalar(0))
      const outlineContours = new cv.MatVector()
      const blobContours = new cv.MatVector()

      try {
        pathMask.copyTo(filled)
        if (!useEnsemble) {
          cv.findContours(pathMask, outlineContours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE)
          for (let index = 0; index < outlineContours.size(); index += 1) {
            const outlineContour = outlineContours.get(index)
            try {
              // Avoid flood-filling huge enclosing contours (e.g. microscope eyepiece ring) so spores inside remain visible.
              if (cv.contourArea(outlineContour) <= maxFillArea) {
                cv.drawContours(filled, outlineContours, index, new cv.Scalar(255), cv.FILLED)
              }
            } finally {
              outlineContour.delete()
            }
          }
        }
        cv.findContours(filled, blobContours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)

        for (let index = 0; index < blobContours.size(); index += 1) {
          const contour = blobContours.get(index)
          try {
            trace(contour, 'generated', 'direct')
            const bounds = cv.boundingRect(contour)
            if (bounds.x <= 0 || bounds.y <= 0 || bounds.x + bounds.width >= source.cols || bounds.y + bounds.height >= source.rows) {
              trace(contour, 'rejected', 'direct', { reason: 'frame' })
              rejectOutline(contour)
              continue
            }
            trace(contour, 'framePassed', 'direct')
            const group = areaGroup(cv.contourArea(contour), referenceArea, directLimits)
            if (group === 'reject') {
              const ratio = cv.contourArea(contour) / referenceArea
              rejectOutline(contour)
              trace(contour, 'rejected', 'direct', { reason: ratio < NOISE_AREA_RATIO ? 'areaBelowNoise' : ratio > OVERSIZE_AREA_RATIO ? 'areaAboveMaximum' : 'areaBelowDirect' })
              continue
            }
            trace(contour, 'areaPassed', 'direct')
            candidates += 1
            if (group === 'direct') {
              directCandidates += 1
              trace(contour, 'geometry', 'direct')
              trace(contour, 'segmentAreaPassed', 'direct')
              evaluateInto(pathResults, contour, directLimits, 'direct')
              continue
            }

            clusterCandidates += 1

            // First attempt native concavity-valley splitting along narrow touching necks
            const valleySegments = splitByConcavityValley(cv, filled, contour, minDefectDepth, maxNeckWidth)
            let fullyHandledByValley = valleySegments.length > 1

            if (valleySegments.length > 1) {
              for (const vSeg of valleySegments) {
                try {
                  const vGroup = areaGroup(cv.contourArea(vSeg), referenceArea, segmentLimits)
                  if (vGroup === 'direct') {
                    trace(vSeg, 'geometry', 'watershed')
                    trace(vSeg, 'segmentAreaPassed', 'watershed')
                    if (!evaluateInto(pathResults, vSeg, segmentLimits, 'watershed')) fullyHandledByValley = false
                  } else if (vGroup === 'cluster') {
                    const subWatershed = watershedSegments(cv, blurred, vSeg)
                    if (!subWatershed.length) fullyHandledByValley = false
                    for (const wsSeg of subWatershed) {
                      try {
                        trace(wsSeg, 'geometry', 'watershed')
                        if (areaGroup(cv.contourArea(wsSeg), referenceArea, segmentLimits) === 'direct') {
                          trace(wsSeg, 'segmentAreaPassed', 'watershed')
                          if (!evaluateInto(pathResults, wsSeg, segmentLimits, 'watershed')) fullyHandledByValley = false
                        } else {
                          fullyHandledByValley = false
                          trace(wsSeg, 'rejected', 'watershed', { reason: 'segmentArea' })
                          rejectOutline(wsSeg)
                        }
                      } finally {
                        wsSeg.delete()
                      }
                    }
                  } else {
                    fullyHandledByValley = false
                    trace(vSeg, 'rejected', 'watershed', { reason: 'segmentArea' })
                    rejectOutline(vSeg)
                  }
                } finally {
                  vSeg.delete()
                }
              }
            }

            if (!fullyHandledByValley) {
              const segments = watershedSegments(cv, blurred, contour)
              const fallbackMatches: SporeMatch[] = []
              if (!segments.length) {
                trace(contour, 'rejected', 'watershed', { reason: 'watershedNoSegments' })
                rejectOutline(contour)
              }
              for (const segment of segments) {
                try {
                  trace(segment, 'geometry', 'watershed')
                  if (areaGroup(cv.contourArea(segment), referenceArea, segmentLimits) === 'direct') {
                    trace(segment, 'segmentAreaPassed', 'watershed')
                    evaluateInto(fallbackMatches, segment, segmentLimits, 'watershed')
                  } else {
                    trace(segment, 'rejected', 'watershed', { reason: 'segmentArea' })
                    rejectOutline(segment)
                  }
                } finally {
                  segment.delete()
                }
              }
              for (const match of fallbackMatches) {
                if (!pathResults.some((existing) => boxIntersectionOverUnion(cv, match, existing) >= 0.5)) {
                  pathResults.push(match)
                }
              }
            }
          } finally {
            contour.delete()
          }
        }

        activePipeline = undefined
        if (tuning?.recoverIncompleteRims && pathIdx === 0) {
          for (let index = 0; index < blobContours.size(); index += 1) {
            const contour = blobContours.get(index)
            try {
              recoverRim(contour)
            } finally {
              contour.delete()
            }
          }
        }
      } finally {
        filled.delete()
        outlineContours.delete()
        blobContours.delete()
      }

      pipelineMatches.push(pathResults)
    }

    type VoteGroup = {
      representative: SporeMatch
      pipelines: Set<number>
    }
    const voteGroups: VoteGroup[] = []

    for (const [pathIdx, pathResults] of pipelineMatches.entries()) {
      for (const candidate of pathResults) {
        let matchedGroup: VoteGroup | undefined
        let bestIoU = 0
        for (const group of voteGroups) {
          const iou = boxIntersectionOverUnion(cv, candidate, group.representative)
          if (iou >= 0.35 && iou > bestIoU) {
            bestIoU = iou
            matchedGroup = group
          }
        }
        if (matchedGroup) {
          matchedGroup.pipelines.add(pathIdx)
          if ((!candidate.recovery && matchedGroup.representative.recovery)
            || (Boolean(candidate.recovery) === Boolean(matchedGroup.representative.recovery)
              && ((matchedGroup.representative.source === 'watershed' && candidate.source === 'direct')
                || (matchedGroup.representative.source === candidate.source
                  && Math.min(candidate.distance, candidate.relativeDistance ?? Infinity)
                    < Math.min(matchedGroup.representative.distance, matchedGroup.representative.relativeDistance ?? Infinity))))) {
            matchedGroup.representative = candidate
          }
        } else {
          voteGroups.push({
            representative: candidate,
            pipelines: new Set([pathIdx]),
          })
        }
      }
    }

    const rimRecoveries = matches.splice(0, matches.length)
    for (const group of voteGroups) {
      const appearanceDistance = Math.min(group.representative.distance, group.representative.relativeDistance ?? Infinity)
      const outcome = group.pipelines.size >= minVotes ? 'accepted'
        : useEnsemble && tuning?.relativeContrast && appearanceDistance < DIRECT_LIMITS.maxDistance * 0.65 ? 'tentative' : 'rejected'
      if (diagnostics) {
        const { centerX, centerY, width, height, angle } = group.representative
        diagnostics.groups.push({
          box: { centerX, centerY, width, height, angle },
          pipelines: [...group.pipelines].map((index) => diagnostics.pipelines[index].name),
          outcome,
        })
        for (const index of group.pipelines) diagnostics.pipelines[index].votingGroups += 1
      }
      if (outcome === 'accepted' && !group.representative.recovery) {
        matches.push({
          ...group.representative,
          id: `match-${matches.length + 1}`,
        })
      } else if (outcome === 'accepted' || outcome === 'tentative') {
        matches.push({
          ...group.representative,
          id: `match-${matches.length + 1}`,
          recovery: group.representative.recovery ?? 'contrast',
        })
      } else if (useEnsemble && rejectedOutlines.length < 500) {
        rejectedOutlines.push(group.representative.outline)
      }
    }

    for (const rimMatch of rimRecoveries) {
      if (!matches.some((existing) => boxIntersectionOverUnion(cv, rimMatch, existing) >= 0.5)) {
        matches.push({
          ...rimMatch,
          id: `match-${matches.length + 1}`,
        })
      }
    }

    if (tuning?.recoverIncompleteRims && preprocessing.mask !== 'edges') {
      const rimContours = new cv.MatVector()
      try {
        cv.morphologyEx(edges, edges, cv.MORPH_CLOSE, kernel)
        cv.findContours(edges, rimContours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
        for (let index = 0; index < rimContours.size(); index += 1) {
          const contour = rimContours.get(index)
          try {
            recoverRim(contour)
          } finally {
            contour.delete()
          }
        }
      } finally {
        rimContours.delete()
      }
    }

    const shapeTemplate = tuning?.completeFromShape
      ? buildShapeTemplate(reference.sampleOutlines?.length ? reference.sampleOutlines : [reference.outline])
      : undefined
    if (shapeTemplate) {
      const shapeEdges = new cv.Mat()
      const shapeContours = new cv.MatVector()
      try {
        cv.morphologyEx(edges, shapeEdges, cv.MORPH_CLOSE, kernel)
        cv.findContours(shapeEdges, shapeContours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)
        const shortSide = Math.min(reference.width, reference.height) * scale
        const targetPerimeter = shapeTemplate.perimeter * scale
        const polygons: { points: GeometryPoint[]; length: number }[] = []
        for (let index = 0; index < shapeContours.size(); index += 1) {
          const contour = shapeContours.get(index)
          try {
            const points: GeometryPoint[] = []
            for (let point = 0; point < contour.data32S.length; point += 2) points.push({ x: contour.data32S[point], y: contour.data32S[point + 1] })
            if (points.length >= 8) polygons.push({ points, length: polygonPerimeter(points) })
          } finally {
            contour.delete()
          }
        }
        // Fitting is the expensive part, so only the contours closest to a spore's perimeter are tried.
        polygons.sort((first, second) => Math.abs(first.length - targetPerimeter) - Math.abs(second.length - targetPerimeter))
        const fits: ShapeFit[] = []
        const fitOptions = {
          scale, shortSide,
          minScale: Math.max(0.8, 1 - dimensionTolerance),
          maxScale: Math.min(1.25, 1 + dimensionTolerance),
        }
        for (const polygon of polygons.slice(0, 250)) {
          const fit = fitShapeTemplate(shapeTemplate, polygon.points, fitOptions)
          if (fit && isShapeFitAccepted(fit, shapeTemplate)) fits.push(fit)
        }
        fits.push(...searchShapeEdges(shapeTemplate, rawShapeEdges.data, source.cols, source.rows, fitOptions))
        fits.sort((first, second) => second.coverage * second.precision - first.coverage * first.precision)
        const shapeLimits = { ...directLimits, maxDistance: Math.max(directLimits.maxDistance, 0.4), qTolerance: Math.max(directLimits.qTolerance, 0.3) }
        for (const fit of fits) {
          if (fit.points.some((point) => point.x <= 0 || point.y <= 0 || point.x >= source.cols - 1 || point.y >= source.rows - 1)) continue
          const completed = cv.matFromArray(fit.points.length, 1, cv.CV_32SC2, fit.points.flatMap((point) => [Math.round(point.x - 0.5), Math.round(point.y - 0.5)]))
          try {
            if (evaluateInto(matches, completed, shapeLimits, 'direct', 'shape')) {
              candidates += 1
              directCandidates += 1
            }
          } finally {
            completed.delete()
          }
        }
      } finally {
        shapeContours.delete()
        shapeEdges.delete()
      }
    }
  } finally {
    for (const mask of pipelineMasks) mask.delete()
    corrected?.delete()
    gray.delete()
    blurred.delete()
    otsuBinary.delete()
    edges.delete()
    rawShapeEdges.delete()
    adaptive.delete()
    hierarchy.delete()
    kernel.delete()
  }

  matches.sort((first, second) => Number(Boolean(first.rejectionSimilarity)) - Number(Boolean(second.rejectionSimilarity)))
  return { matches, candidates, directCandidates, clusterCandidates, rejectedOutlines, ...(diagnostics ? { diagnostics } : {}) }
}
