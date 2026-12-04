import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const shapeModule = { exports: {} }
new Function('module', 'exports', ts.transpileModule(readFileSync(new URL('../src/outlineShape.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(shapeModule, shapeModule.exports)
const { buildShapeTemplate, fitShapeTemplate, isShapeFitAccepted, searchShapeEdges } = shapeModule.exports

const ellipse = (centerX, centerY, a, b, angle, from = 0, to = 2 * Math.PI, count = 160) => Array.from({ length: count }, (_, index) => {
  const theta = from + (to - from) * index / (count - 1)
  const x = a * Math.cos(theta)
  const y = b * Math.sin(theta)
  return { x: centerX + x * Math.cos(angle) - y * Math.sin(angle), y: centerY + x * Math.sin(angle) + y * Math.cos(angle) }
})

const samples = [ellipse(50, 50, 24, 12, 0.3), ellipse(200, 90, 25, 12, 1.2), ellipse(90, 150, 23, 12.5, -0.6)]
const template = buildShapeTemplate(samples)
const options = { scale: 1, shortSide: 24 }

test('asymmetric outlines align by rotation even when their principal axes disagree', () => {
  const outline = (axisNoise, angle) => Array.from({ length: 192 }, (_, index) => {
    const theta = index * 2 * Math.PI / 192
    const radius = 20 * (1 + 0.15 * Math.cos(3 * theta) + axisNoise * Math.cos(2 * theta))
    return { x: 100 + radius * Math.cos(theta + angle), y: 100 + radius * Math.sin(theta + angle) }
  })
  const first = outline(0.02, 0)
  const second = outline(-0.02, 0.9)
  const combined = buildShapeTemplate([first, second])
  const individual = buildShapeTemplate([first])
  const meanSpread = combined.spread.reduce((sum, value) => sum + value, 0) / combined.spread.length
  assert.ok(meanSpread < 0.7, `spread ${meanSpread}`)
  const radii = combined.points.map((point) => Math.hypot(point.x, point.y))
  assert.ok(Math.max(...radii) / Math.min(...radii) > 1.2)
  assert.ok(shapeModule.exports.shapeProfileSimilarity(
    shapeModule.exports.normalizedShapeProfile(individual.points),
    shapeModule.exports.normalizedShapeProfile(combined.points),
  ) > 0.97)
})

test('a complete rotated spore outline is fitted with full coverage', () => {
  const fit = fitShapeTemplate(template, ellipse(300, 200, 24, 12, 2.2), options)
  assert.ok(fit && isShapeFitAccepted(fit, template))
  assert.ok(fit.coverage > 0.9)
})

test('an outline missing a low-contrast side still fits and is completed', () => {
  // An open arc covering about 70% of the perimeter cannot be closed by a polygon, so the missing side is
  // bridged by a straight chord, as a traced contour would do.
  const fit = fitShapeTemplate(template, ellipse(300, 200, 24, 12, 0.8, 0.5, 0.5 + 1.4 * Math.PI), options)
  assert.ok(fit && isShapeFitAccepted(fit, template))
  assert.ok(Math.abs(fit.points.reduce((sum, point) => sum + point.x, 0) / fit.points.length - 300) < 4)
})

test('a contour of a different shape is not accepted', () => {
  const round = ellipse(300, 200, 18, 18, 0)
  const fit = fitShapeTemplate(template, round, options)
  assert.ok(!fit || !isShapeFitAccepted(fit, template))
  const straight = Array.from({ length: 80 }, (_, index) => ({ x: 300 + index, y: 200 + (index % 2) }))
  const lineFit = fitShapeTemplate(template, straight, options)
  assert.ok(!lineFit || !isShapeFitAccepted(lineFit, template))
})

function rasterEdges(width, height, points) {
  const edges = new Uint8Array(width * height)
  for (const point of points) {
    const x = Math.round(point.x)
    const y = Math.round(point.y)
    if (x >= 0 && y >= 0 && x < width && y < height) edges[y * width + x] = 255
  }
  return edges
}

test('edge voting completes a rotated spore from disconnected arcs without joining them', () => {
  const angle = 0.8
  const arcs = [0, 1, 2, 3].flatMap((sector) =>
    ellipse(90, 80, 24, 12, angle, sector * Math.PI / 2 + 0.1, (sector + 1) * Math.PI / 2 - 0.15, 100))
  const fits = searchShapeEdges(template, rasterEdges(180, 160, arcs), 180, 160, options)
  assert.ok(fits.length > 0)
  const fit = fits[0]
  const centerX = fit.points.reduce((sum, point) => sum + point.x, 0) / fit.points.length
  const centerY = fit.points.reduce((sum, point) => sum + point.y, 0) / fit.points.length
  assert.ok(Math.abs(centerX - 90) < 3, `${centerX}`)
  assert.ok(Math.abs(centerY - 80) < 3, `${centerY}`)
  assert.ok(fit.coverage >= 0.65)
  assert.equal(fits.length, 1)
})

test('edge search rejects empty images, isolated lines and short arcs', () => {
  assert.deepEqual(searchShapeEdges(template, new Uint8Array(180 * 160), 180, 160, options), [])
  const line = Array.from({ length: 80 }, (_, index) => ({ x: 50 + index, y: 80 }))
  const arc = ellipse(90, 80, 24, 12, 0.3, 0, Math.PI / 2, 100)
  for (const points of [line, arc, ellipse(90, 80, 18, 18, 0)]) {
    assert.deepEqual(searchShapeEdges(template, rasterEdges(180, 160, points), 180, 160, options), [])
  }
})

test('edge voting tolerates a missing side and gaps in the remaining outline', () => {
  const arcs = [0, 1, 2].flatMap((sector) =>
    ellipse(90, 80, 24, 12, 0.6, sector * Math.PI / 2 + 0.08, (sector + 1) * Math.PI / 2 - 0.1, 120))
  const fits = searchShapeEdges(template, rasterEdges(180, 160, arcs), 180, 160, options)
  assert.ok(fits.length > 0)
  const centerX = fits[0].points.reduce((sum, point) => sum + point.x, 0) / fits[0].points.length
  const centerY = fits[0].points.reduce((sum, point) => sum + point.y, 0) / fits[0].points.length
  assert.ok(Math.abs(centerX - 90) < 3)
  assert.ok(Math.abs(centerY - 80) < 3)
})

test('edge search respects processing scale, size limits and image boundaries', () => {
  const scaled = ellipse(70, 60, 12, 6, 1.1)
  const fits = searchShapeEdges(template, rasterEdges(140, 120, scaled), 140, 120, { scale: 0.5, shortSide: 12, minScale: 1, maxScale: 1 })
  assert.ok(fits.length > 0)
  const fit = fits[0]
  assert.equal(fit.scale, 1)
  assert.ok(Math.abs(fit.points.reduce((sum, point) => sum + point.x, 0) / fit.points.length / 0.5 - 140) < 4)
  const clipped = ellipse(5, 60, 24, 12, 0)
  assert.deepEqual(searchShapeEdges(template, rasterEdges(140, 120, clipped), 140, 120, options), [])
  const oversized = ellipse(70, 60, 36, 18, 0.3)
  assert.deepEqual(searchShapeEdges(template, rasterEdges(140, 120, oversized), 140, 120, { ...options, minScale: 1, maxScale: 1 }), [])
})
