import type { GeometryPoint } from './boxGeometry'

/** Consensus spore outline in a frame centred on the spore with the long axis along x. */
export type ShapeTemplate = {
  points: GeometryPoint[]
  /** Per-point disagreement between the reviewed samples, in the same units as `points`. */
  spread: number[]
  perimeter: number
  sampleCount: number
}

export type ShapeFit = {
  /** Template transformed onto the candidate, in the candidate's coordinates. */
  points: GeometryPoint[]
  /** Fraction of the template perimeter that lies on the candidate contour. */
  coverage: number
  /** Longest contiguous supported arc as a fraction of the perimeter. */
  longestRun: number
  /** Fraction of the candidate contour explained by the template. */
  precision: number
  /** Mean distance between supported template points and the contour, as a fraction of the tolerance. */
  residual: number
  scale: number
}

export type ShapeFitOptions = {
  /** Multiplier from template units to candidate coordinates. */
  scale: number
  shortSide: number
  minScale?: number
  maxScale?: number
}

const BINS = 96
const COARSE_STEP = 2
const CONTOUR_POINTS = 96
const COARSE_CONTOUR_STEP = 2
const INIT_ROTATIONS = 8

type Pose = { x: number; y: number; angle: number; scale: number }

export function outlineThumbnailPoints(points: readonly GeometryPoint[]) {
  const maxX = Math.max(...points.map((point) => Math.abs(point.x)))
  const maxY = Math.max(...points.map((point) => Math.abs(point.y)))
  const scale = Math.min(42 / maxX, 22 / maxY)
  return [...points, points[0]].map((point) => `${50 + point.x * scale},${30 + point.y * scale}`).join(' ')
}

function polygonLength(points: readonly GeometryPoint[]) {
  let length = 0
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length]
    length += Math.hypot(next.x - points[index].x, next.y - points[index].y)
  }
  return length
}

function resample(points: readonly GeometryPoint[], count: number): GeometryPoint[] {
  const total = polygonLength(points)
  if (points.length < 3 || total <= 0) return []
  const result: GeometryPoint[] = []
  let segment = 0
  let segmentStart = 0
  let segmentLength = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y)
  for (let index = 0; index < count; index += 1) {
    const target = total * index / count
    while (segmentStart + segmentLength < target && segment < points.length - 1) {
      segmentStart += segmentLength
      segment += 1
      const next = points[(segment + 1) % points.length]
      segmentLength = Math.hypot(next.x - points[segment].x, next.y - points[segment].y)
    }
    const from = points[segment]
    const to = points[(segment + 1) % points.length]
    const fraction = segmentLength > 0 ? Math.min(1, Math.max(0, (target - segmentStart) / segmentLength)) : 0
    result.push({ x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction })
  }
  return result
}

function median(values: number[]) {
  const sorted = [...values].sort((first, second) => first - second)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Distance from each outline point along rays from the centroid, in a frame aligned to the long axis. */
function radialProfile(outline: readonly GeometryPoint[]): number[] | undefined {
  const points = resample(outline, 128)
  if (!points.length) return undefined
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length
  let xx = 0
  let yy = 0
  let xy = 0
  for (const point of points) {
    xx += (point.x - meanX) ** 2
    yy += (point.y - meanY) ** 2
    xy += (point.x - meanX) * (point.y - meanY)
  }
  const angle = 0.5 * Math.atan2(2 * xy, xx - yy)
  const cosine = Math.cos(angle)
  const sine = Math.sin(angle)
  const local = points.map((point) => ({
    x: (point.x - meanX) * cosine + (point.y - meanY) * sine,
    y: -(point.x - meanX) * sine + (point.y - meanY) * cosine,
  }))
  const profile = new Array<number>(BINS).fill(Number.NaN)
  for (let bin = 0; bin < BINS; bin += 1) {
    const theta = 2 * Math.PI * bin / BINS
    const dx = Math.cos(theta)
    const dy = Math.sin(theta)
    let best = Number.NaN
    for (let index = 0; index < local.length; index += 1) {
      const from = local[index]
      const to = local[(index + 1) % local.length]
      const ex = to.x - from.x
      const ey = to.y - from.y
      const denominator = dx * ey - dy * ex
      if (Math.abs(denominator) < 1e-9) continue
      const distance = (from.x * ey - from.y * ex) / denominator
      const along = (from.x * dy - from.y * dx) / denominator
      if (along >= 0 && along <= 1 && distance > 0 && !(distance <= best)) best = distance
    }
    profile[bin] = best
  }
  if (profile.every(Number.isNaN)) return undefined
  for (let bin = 0; bin < BINS; bin += 1) {
    if (!Number.isNaN(profile[bin])) continue
    for (let offset = 1; offset < BINS; offset += 1) {
      const neighbour = profile[(bin + offset) % BINS]
      if (!Number.isNaN(neighbour)) { profile[bin] = neighbour; break }
    }
  }
  return profile.map((value, bin) => {
    const filtered = median([profile[(bin + BINS - 1) % BINS], value, profile[(bin + 1) % BINS]])
    return Math.abs(value - filtered) > Math.max(1, value * 0.04) ? filtered : value
  })
}

export function normalizedShapeProfile(outline: readonly GeometryPoint[]): number[] | undefined {
  const profile = radialProfile(outline)
  if (!profile) return undefined
  const mean = profile.reduce((sum, value) => sum + value, 0) / profile.length
  return mean > 0 ? profile.map((value) => value / mean) : undefined
}

function alignedShapeProfile(reference: readonly number[], candidate: readonly number[], allowReflection = true) {
  if (reference.length !== BINS || candidate.length !== BINS) throw new Error('Invalid shape profile')
  let best = Infinity
  let bestShift = 0
  let bestMirrored = false
  for (let shift = 0; shift < BINS; shift += 1) {
    let direct = 0
    let mirrored = 0
    for (let index = 0; index < BINS; index += 1) {
      direct += Math.abs(reference[index] - candidate[(index + shift) % BINS])
      mirrored += Math.abs(reference[index] - candidate[(BINS + shift - index) % BINS])
    }
    if (direct < best) { best = direct; bestShift = shift; bestMirrored = false }
    if (allowReflection && mirrored < best) { best = mirrored; bestShift = shift; bestMirrored = true }
  }
  return {
    distance: best / BINS,
    profile: reference.map((_, index) => candidate[(BINS + bestShift + (bestMirrored ? -index : index)) % BINS]),
  }
}

export function shapeProfileSimilarity(reference: readonly number[], candidate: readonly number[]) {
  return Math.exp(-3 * alignedShapeProfile(reference, candidate).distance)
}

export function combineShapeProfiles(reference: readonly number[], others: readonly (readonly number[])[]) {
  if (!others.length) return [...reference]
  const aligned = others.map((profile) => alignedShapeProfile(reference, profile).profile)
  return reference.map((value, index) =>
    (value + aligned.reduce((sum, profile) => sum + profile[index], 0) / aligned.length) / 2)
}

/** Builds a consensus outline: per-angle median of all reviewed outlines with their disagreement as spread. */
export function buildShapeTemplate(outlines: readonly (readonly GeometryPoint[])[]): ShapeTemplate | undefined {
  const profiles = outlines.map((outline) => radialProfile(outline)).filter((profile): profile is number[] => !!profile)
  if (!profiles.length) return undefined
  const aligned = [profiles[0]]
  const firstMean = profiles[0].reduce((sum, value) => sum + value, 0) / BINS
  const normalizedFirst = profiles[0].map((value) => value / firstMean)
  for (const profile of profiles.slice(1)) {
    const mean = profile.reduce((sum, value) => sum + value, 0) / BINS
    const normalized = profile.map((value) => value / mean)
    aligned.push(alignedShapeProfile(normalizedFirst, normalized, false).profile.map((value) => value * mean))
  }
  const radii: number[] = []
  const spread: number[] = []
  for (let bin = 0; bin < BINS; bin += 1) {
    const values = aligned.map((profile) => profile[bin])
    const centre = median(values)
    radii.push(centre)
    spread.push(median(values.map((value) => Math.abs(value - centre))) * 1.4826)
  }
  const points = radii.map((radius, bin) => ({ x: radius * Math.cos(2 * Math.PI * bin / BINS), y: radius * Math.sin(2 * Math.PI * bin / BINS) }))
  return { points, spread, perimeter: polygonLength(points), sampleCount: aligned.length }
}

function transform(points: readonly GeometryPoint[], pose: Pose) {
  const cosine = Math.cos(pose.angle) * pose.scale
  const sine = Math.sin(pose.angle) * pose.scale
  return points.map((point) => ({ x: pose.x + cosine * point.x - sine * point.y, y: pose.y + sine * point.x + cosine * point.y }))
}

function nearestSquared(x: number, y: number, points: readonly GeometryPoint[], step = 1) {
  let best = Infinity
  let bestIndex = 0
  for (let index = 0; index < points.length; index += step) {
    const distance = (points[index].x - x) ** 2 + (points[index].y - y) ** 2
    if (distance < best) { best = distance; bestIndex = index }
  }
  return { distance: best, index: bestIndex }
}

function segmentDistance(x: number, y: number, polygon: readonly GeometryPoint[]) {
  let best = Infinity
  for (let index = 0; index < polygon.length; index += 1) {
    const from = polygon[index]
    const to = polygon[(index + 1) % polygon.length]
    const ex = to.x - from.x
    const ey = to.y - from.y
    const lengthSquared = ex * ex + ey * ey
    const fraction = lengthSquared > 0 ? Math.min(1, Math.max(0, ((x - from.x) * ex + (y - from.y) * ey) / lengthSquared)) : 0
    best = Math.min(best, Math.hypot(x - from.x - ex * fraction, y - from.y - ey * fraction))
  }
  return best
}

/** Iteratively fits a similarity transform of the template to the nearby contour points, ignoring unsupported parts. */
function refine(template: readonly GeometryPoint[], contour: readonly GeometryPoint[], start: Pose, iterations: number, firstGate: number, lastGate: number, limits: [number, number], templateStep: number, contourStep: number) {
  let pose = start
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const gate = firstGate * (iterations > 1 ? (lastGate / firstGate) ** (iteration / (iterations - 1)) : 1)
    const moved = transform(template, pose)
    const sourcePoints: GeometryPoint[] = []
    const targetPoints: GeometryPoint[] = []
    for (let index = 0; index < template.length; index += templateStep) {
      const nearest = nearestSquared(moved[index].x, moved[index].y, contour, contourStep)
      if (Math.sqrt(nearest.distance) > gate) continue
      sourcePoints.push(template[index])
      targetPoints.push(contour[nearest.index])
    }
    if (sourcePoints.length < 8) return undefined
    const sourceX = sourcePoints.reduce((sum, point) => sum + point.x, 0) / sourcePoints.length
    const sourceY = sourcePoints.reduce((sum, point) => sum + point.y, 0) / sourcePoints.length
    const targetX = targetPoints.reduce((sum, point) => sum + point.x, 0) / targetPoints.length
    const targetY = targetPoints.reduce((sum, point) => sum + point.y, 0) / targetPoints.length
    let dot = 0
    let cross = 0
    let energy = 0
    for (let index = 0; index < sourcePoints.length; index += 1) {
      const ax = sourcePoints[index].x - sourceX
      const ay = sourcePoints[index].y - sourceY
      const bx = targetPoints[index].x - targetX
      const by = targetPoints[index].y - targetY
      dot += ax * bx + ay * by
      cross += ax * by - ay * bx
      energy += ax * ax + ay * ay
    }
    if (energy <= 0) return undefined
    const angle = Math.atan2(cross, dot)
    const scale = Math.min(limits[1], Math.max(limits[0], Math.hypot(dot, cross) / energy))
    const cosine = Math.cos(angle) * scale
    const sine = Math.sin(angle) * scale
    pose = { angle, scale, x: targetX - (cosine * sourceX - sine * sourceY), y: targetY - (sine * sourceX + cosine * sourceY) }
  }
  return pose
}

function trimmedCost(template: readonly GeometryPoint[], contour: readonly GeometryPoint[], pose: Pose, cap: number) {
  const moved = transform(template, pose)
  let cost = 0
  for (let index = 0; index < moved.length; index += COARSE_STEP) cost += Math.min(nearestSquared(moved[index].x, moved[index].y, contour).distance, cap * cap)
  return cost
}

/**
 * Fits the consensus outline to a possibly incomplete candidate contour. Unsupported template parts
 * (for example a low-contrast side) are not penalised; the supported arc has to be long and tight.
 */
export function fitShapeTemplate(template: ShapeTemplate, rawContour: readonly GeometryPoint[], options: ShapeFitOptions): ShapeFit | undefined {
  const { scale: unit, shortSide } = options
  const limits: [number, number] = [options.minScale ?? 0.8, options.maxScale ?? 1.25]
  const length = polygonLength(rawContour)
  const perimeter = template.perimeter * unit
  if (length < perimeter * 0.25 || length > perimeter * 2.2) return undefined
  const contour = resample(rawContour, CONTOUR_POINTS)
  if (!contour.length) return undefined
  const minX = Math.min(...contour.map((point) => point.x))
  const maxX = Math.max(...contour.map((point) => point.x))
  const minY = Math.min(...contour.map((point) => point.y))
  const maxY = Math.max(...contour.map((point) => point.y))
  const diameter = 2 * Math.max(...template.points.map((point) => Math.hypot(point.x, point.y))) * unit
  if (Math.hypot(maxX - minX, maxY - minY) > diameter * 1.5) return undefined

  const scaledTemplate = template.points.map((point) => ({ x: point.x * unit, y: point.y * unit }))
  const centroidX = contour.reduce((sum, point) => sum + point.x, 0) / contour.length
  const centroidY = contour.reduce((sum, point) => sum + point.y, 0) / contour.length
  const offset = shortSide * 0.4
  const centres = [{ x: centroidX, y: centroidY }]
  for (let direction = 0; direction < 8; direction += 1) {
    centres.push({ x: centroidX + offset * Math.cos(direction * Math.PI / 4), y: centroidY + offset * Math.sin(direction * Math.PI / 4) })
  }
  const cap = shortSide * 0.25
  const coarse: { pose: Pose; cost: number }[] = []
  for (const centre of centres) {
    for (let rotation = 0; rotation < INIT_ROTATIONS; rotation += 1) {
      const start: Pose = { x: centre.x, y: centre.y, angle: rotation * 2 * Math.PI / INIT_ROTATIONS, scale: 1 }
      const pose = refine(scaledTemplate, contour, start, 4, shortSide * 0.45, shortSide * 0.15, limits, COARSE_STEP, COARSE_CONTOUR_STEP)
      if (pose) coarse.push({ pose, cost: trimmedCost(scaledTemplate, contour, pose, cap) })
    }
  }
  coarse.sort((first, second) => first.cost - second.cost)

  const tolerance = Math.max(1.5, shortSide * 0.06)
  let best: ShapeFit | undefined
  let bestScore = -Infinity
  for (const { pose: coarsePose } of coarse.slice(0, 4)) {
    const pose = refine(scaledTemplate, contour, coarsePose, 10, shortSide * 0.15, tolerance * 1.5, limits, 1, 1)
    if (!pose) continue
    const moved = transform(scaledTemplate, pose)
    const covered = moved.map((point, index) => segmentDistance(point.x, point.y, contour) <= tolerance + 1.5 * template.spread[index] * unit * pose.scale)
    const bridged = covered.map((value, index) => value || (covered[(index + BINS - 1) % BINS] && covered[(index + 1) % BINS]))
    let supported = 0
    let residualSum = 0
    covered.forEach((value, index) => {
      if (!value) return
      supported += 1
      residualSum += segmentDistance(moved[index].x, moved[index].y, contour)
    })
    let longestRun = 0
    if (bridged.every(Boolean)) longestRun = BINS
    else {
      const first = bridged.indexOf(false)
      let run = 0
      for (let step = 1; step <= BINS; step += 1) {
        if (bridged[(first + step) % BINS]) { run += 1; longestRun = Math.max(longestRun, run) } else run = 0
      }
    }
    const explained = contour.filter((point) => segmentDistance(point.x, point.y, moved) <= tolerance * 2).length
    const fit: ShapeFit = {
      points: moved,
      coverage: supported / BINS,
      longestRun: longestRun / BINS,
      precision: explained / contour.length,
      residual: supported ? residualSum / supported / tolerance : Infinity,
      scale: pose.scale,
    }
    const score = fit.coverage * fit.precision - fit.residual * 0.05
    if (score > bestScore) { bestScore = score; best = fit }
  }
  return best
}

/** Whether a fit is strong enough to treat the candidate as a spore with a partly missing outline. */
export function isShapeFitAccepted(fit: ShapeFit, template: ShapeTemplate) {
  const minimumCoverage = template.sampleCount >= 3 ? 0.55 : 0.65
  return fit.coverage >= minimumCoverage && fit.longestRun >= 0.35 && fit.precision >= 0.8 && fit.residual <= 0.6
}

/** Searches disconnected raster edges without closing gaps into artificial contour segments. */
export function searchShapeEdges(template: ShapeTemplate, edges: Uint8Array, width: number, height: number, options: ShapeFitOptions): ShapeFit[] {
  if (edges.length !== width * height || width <= 0 || height <= 0 || options.scale <= 0 || options.shortSide <= 0) {
    throw new Error('Invalid edge image or shape search dimensions')
  }
  const cell = Math.max(2, options.shortSide / 8)
  const columns = Math.ceil(width / cell)
  const rows = Math.ceil(height / cell)
  const seeds = new Int32Array(columns * rows).fill(-1)
  const occupied: number[] = []
  const distances = new Float32Array(edges.length).fill(Infinity)
  for (let index = 0; index < edges.length; index += 1) {
    if (!edges[index]) continue
    distances[index] = 0
    const bin = Math.floor(index / width / cell) * columns + Math.floor((index % width) / cell)
    if (seeds[bin] < 0) { seeds[bin] = index; occupied.push(bin) }
  }
  if (!occupied.length) return []
  // Two-pass chamfer distances let every pose query edge support in constant time.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      let distance = distances[index]
      if (x > 0) distance = Math.min(distance, distances[index - 1] + 1)
      if (y > 0) {
        distance = Math.min(distance, distances[index - width] + 1)
        if (x > 0) distance = Math.min(distance, distances[index - width - 1] + Math.SQRT2)
        if (x + 1 < width) distance = Math.min(distance, distances[index - width + 1] + Math.SQRT2)
      }
      distances[index] = distance
    }
  }
  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const index = y * width + x
      let distance = distances[index]
      if (x + 1 < width) distance = Math.min(distance, distances[index + 1] + 1)
      if (y + 1 < height) {
        distance = Math.min(distance, distances[index + width] + 1)
        if (x > 0) distance = Math.min(distance, distances[index + width - 1] + Math.SQRT2)
        if (x + 1 < width) distance = Math.min(distance, distances[index + width + 1] + Math.SQRT2)
      }
      distances[index] = distance
    }
  }
  const points = resample(template.points, BINS).map((point) => ({ x: point.x * options.scale, y: point.y * options.scale }))
  const tolerance = Math.max(2, options.shortSide * 0.06)
  const minimumScale = options.minScale ?? 0.8
  const maximumScale = options.maxScale ?? 1.25
  const sizes = [...new Set([minimumScale, (minimumScale + maximumScale) / 2, maximumScale])]
  const accumulator = new Uint32Array(seeds.length)
  const hypotheses: { pose: Pose; votes: number }[] = []
  const stride = Math.max(1, Math.ceil(occupied.length / 40000))
  for (const size of sizes) {
    for (let rotation = 0; rotation < 12; rotation += 1) {
      const angle = rotation * Math.PI / 6
      const offsets = transform(points.filter((_, index) => index % 4 === 0), { x: 0, y: 0, angle, scale: size })
      const touched: number[] = []
      for (let seed = 0; seed < occupied.length; seed += stride) {
        const pixel = seeds[occupied[seed]]
        const x = pixel % width
        const y = Math.floor(pixel / width)
        for (const offset of offsets) {
          const cx = Math.floor((x - offset.x) / cell)
          const cy = Math.floor((y - offset.y) / cell)
          if (cx < 0 || cy < 0 || cx >= columns || cy >= rows) continue
          const bin = cy * columns + cx
          if (accumulator[bin] === 0) touched.push(bin)
          accumulator[bin] += 1
        }
      }
      const peaks: number[] = []
      for (const bin of touched) {
        if (accumulator[bin] < 6) continue
        const x = bin % columns
        const y = Math.floor(bin / columns)
        let maximum = true
        for (let dy = -1; dy <= 1 && maximum; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (x + dx < 0 || x + dx >= columns || y + dy < 0 || y + dy >= rows) continue
            const neighbour = (y + dy) * columns + x + dx
            if (accumulator[neighbour] > accumulator[bin]
              || (accumulator[neighbour] === accumulator[bin] && neighbour < bin)) { maximum = false; break }
          }
        }
        if (!maximum) continue
        peaks.push(bin)
        peaks.sort((first, second) => accumulator[second] - accumulator[first])
        if (peaks.length > 12) peaks.pop()
      }
      for (const bin of peaks) {
        hypotheses.push({
          pose: { x: (bin % columns + 0.5) * cell, y: (Math.floor(bin / columns) + 0.5) * cell, angle, scale: size },
          votes: accumulator[bin],
        })
      }
      for (const bin of touched) accumulator[bin] = 0
    }
  }
  const edgeDistance = (point: GeometryPoint) => {
    const x = Math.round(point.x)
    const y = Math.round(point.y)
    return x < 0 || y < 0 || x >= width || y >= height ? Infinity : distances[y * width + x]
  }
  const cost = (pose: Pose) => transform(points, pose).reduce((sum, point) => sum + Math.min(edgeDistance(point), tolerance * 3) ** 2, 0)
  hypotheses.sort((first, second) => second.votes - first.votes)
  const fits: ShapeFit[] = []
  for (const hypothesis of hypotheses.slice(0, 160)) {
    let pose = hypothesis.pose
    let bestCost = cost(pose)
    for (let iteration = 0; iteration < 4; iteration += 1) {
      const factor = 2 ** -iteration
      for (const key of ['x', 'y', 'angle', 'scale'] as const) {
        const step = (key === 'angle' ? Math.PI / 12 : key === 'scale' ? 0.08 : cell) * factor
        const start = pose
        for (const direction of [-1, 1]) {
          const candidate = { ...start, [key]: start[key] + direction * step }
          if (candidate.scale < minimumScale || candidate.scale > maximumScale) continue
          const candidateCost = cost(candidate)
          if (candidateCost < bestCost) { pose = candidate; bestCost = candidateCost }
        }
      }
    }
    const moved = transform(points, pose)
    if (moved.some((point) => point.x <= 0 || point.y <= 0 || point.x >= width - 1 || point.y >= height - 1)) continue
    const errors = moved.map(edgeDistance)
    const supported = errors.filter((distance) => distance <= tolerance)
    if (supported.length / BINS < (template.sampleCount >= 3 ? 0.65 : 0.7)) continue
    const covered = errors.map((distance) => distance <= tolerance)
    const bridged = covered.map((value, index) => value || (covered[(index + BINS - 1) % BINS] && covered[(index + 1) % BINS]))
    let longestRun = 0
    let run = 0
    for (let index = 0; index < BINS * 2; index += 1) {
      run = bridged[index % BINS] ? run + 1 : 0
      longestRun = Math.max(longestRun, Math.min(BINS, run))
    }
    const supportedSectors = [0, 1, 2, 3].filter((sector) => covered.slice(sector * 24, sector * 24 + 24).filter(Boolean).length >= 8).length
    if (longestRun / BINS < 0.18 || supportedSectors < 3) continue
    const minX = Math.max(0, Math.floor(Math.min(...moved.map((point) => point.x)) / cell))
    const maxX = Math.min(columns - 1, Math.floor(Math.max(...moved.map((point) => point.x)) / cell))
    const minY = Math.max(0, Math.floor(Math.min(...moved.map((point) => point.y)) / cell))
    const maxY = Math.min(rows - 1, Math.floor(Math.max(...moved.map((point) => point.y)) / cell))
    let observed = 0
    let explained = 0
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const pixel = seeds[y * columns + x]
        if (pixel < 0) continue
        observed += 1
        if (segmentDistance(pixel % width, Math.floor(pixel / width), moved) <= tolerance * 2) explained += 1
      }
    }
    const fit: ShapeFit = {
      points: moved, coverage: supported.length / BINS, longestRun: longestRun / BINS,
      residual: supported.reduce((sum, value) => sum + value, 0) / supported.length / tolerance,
      precision: explained / Math.max(1, observed), scale: pose.scale,
    }
    if (fit.precision >= 0.8 && fit.residual <= 0.55) fits.push(fit)
  }
  fits.sort((first, second) => second.coverage * second.precision - first.coverage * first.precision)
  return fits.filter((fit, index) => {
    const centre = (points: GeometryPoint[]) => ({
      x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
      y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
    })
    const current = centre(fit.points)
    return !fits.slice(0, index).some((other) => {
      const previous = centre(other.points)
      return Math.hypot(current.x - previous.x, current.y - previous.y) < options.shortSide * 0.5
    })
  })
}
