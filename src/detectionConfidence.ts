import type { OrientedBox } from './boxGeometry'
import type { ReferenceFeatures } from './referenceFeatures'
import type { ReviewedRejection } from './sporeMatching'

export const MAX_REVIEW_MATCHES = 50

export type ConfidenceCandidate = OrientedBox & {
  distance: number
  relativeDistance?: number
  appearanceHistogram: number[]
  shapeSimilarity?: number
}

export type SetDimensions = { length: number; width: number }
export type ConfidenceRejection = { width: number; height: number; histogram: number[] }

export function limitReviewCandidates<T extends { id: string; confidence?: number; distance?: number }>(
  detections: readonly T[],
) {
  const reference = detections.filter((detection) => detection.id === 'reference-spore')
  const matches = detections
    .map((detection, index) => ({ detection, index }))
    .filter(({ detection }) => detection.id !== 'reference-spore')
    .sort((first, second) =>
      (second.detection.confidence ?? -1) - (first.detection.confidence ?? -1)
      || (second.detection.distance === undefined
        ? -1
        : Math.round((1 - Math.max(0, Math.min(1, second.detection.distance))) * 100))
        - (first.detection.distance === undefined
          ? -1
          : Math.round((1 - Math.max(0, Math.min(1, first.detection.distance))) * 100))
      || first.index - second.index,
    )
    .slice(0, MAX_REVIEW_MATCHES)
    .map(({ detection }) => detection)
  return [...reference, ...matches]
}

export function compactHistogram(histogram: readonly number[]) {
  const compact = new Array<number>(32).fill(0)
  for (let index = 0; index < histogram.length; index += 1) {
    compact[Math.floor(index * compact.length / histogram.length)] += histogram[index]
  }
  return compact
}

function histogramDistance(first: readonly number[], second: readonly number[]) {
  let coefficient = 0
  let firstTotal = 0
  let secondTotal = 0
  for (let index = 0; index < first.length; index += 1) {
    coefficient += Math.sqrt(first[index] * second[index])
    firstTotal += first[index]
    secondTotal += second[index]
  }
  if (firstTotal <= 0 || secondTotal <= 0) return 1
  return Math.sqrt(Math.max(0, 1 - coefficient / Math.sqrt(firstTotal * secondTotal)))
}

function median(values: number[]) {
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}

export function setDimensionProfile(samples: readonly SetDimensions[]) {
  if (!samples.length) return undefined
  const lengths = samples.map((sample) => Math.log(sample.length))
  const widths = samples.map((sample) => Math.log(sample.width))
  const length = median(lengths)
  const width = median(widths)
  return {
    length,
    width,
    lengthSpread: Math.max(0.15, median(lengths.map((value) => Math.abs(value - length)))),
    widthSpread: Math.max(0.15, median(widths.map((value) => Math.abs(value - width)))),
  }
}

export function confidenceRejections(rejections: readonly ReviewedRejection[]): ConfidenceRejection[] {
  return rejections.map(({ features }) => ({
    width: features.width,
    height: features.height,
    histogram: compactHistogram(features.histogram),
  }))
}

export function detectionConfidence(
  candidate: ConfidenceCandidate,
  reference: ReferenceFeatures,
  rejections: readonly ConfidenceRejection[],
  setProfile?: ReturnType<typeof setDimensionProfile>,
  pixelsPerUnit?: number,
) {
  const appearance = 1 - Math.min(1, Math.max(0, Math.min(candidate.distance, candidate.relativeDistance ?? Infinity)))
  const sizeError = (Math.abs(Math.log(candidate.width / reference.width)) + Math.abs(Math.log(candidate.height / reference.height))) / 2
  const size = Math.exp(-sizeError / 0.35)
  let total = 0.4 * appearance + 0.3 * size
  let weight = 0.7
  if (candidate.shapeSimilarity !== undefined) {
    total += 0.3 * candidate.shapeSimilarity
    weight += 0.3
  }
  if (setProfile && pixelsPerUnit) {
    const lengthError = Math.abs(Math.log(candidate.width / pixelsPerUnit) - setProfile.length) / setProfile.lengthSpread
    const widthError = Math.abs(Math.log(candidate.height / pixelsPerUnit) - setProfile.width) / setProfile.widthSpread
    total += 0.3 * Math.exp(-(lengthError + widthError) / 2)
    weight += 0.3
  }
  let penalty = 0
  for (const rejection of rejections) {
    const geometry = Math.min(1, Math.abs(Math.log(candidate.width / rejection.width)) + Math.abs(Math.log(candidate.height / rejection.height)))
    const distance = 0.75 * histogramDistance(candidate.appearanceHistogram, rejection.histogram) + 0.25 * geometry
    penalty = Math.max(penalty, 0.6 * Math.exp(-4 * distance))
  }
  return Math.round(100 * total / weight * (1 - penalty))
}
