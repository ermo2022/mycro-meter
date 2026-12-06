import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

function sourceModule(name) {
  const module = { exports: {} }
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')
  new Function('module', 'exports', ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(module, module.exports)
  return module.exports
}

const { compactHistogram, confidenceRejections, detectionConfidence, limitReviewCandidates, MAX_REVIEW_MATCHES, setDimensionProfile } = sourceModule('detectionConfidence')
const { combineShapeProfiles, normalizedShapeProfile, shapeProfileSimilarity } = sourceModule('outlineShape')
const histogram = (bin) => Array.from({ length: 256 }, (_, index) => index === bin ? 1 : 0)
const reference = { width: 40, height: 20, histogram: histogram(32) }
const candidate = {
  centerX: 0, centerY: 0, width: 40, height: 20, angle: 0,
  distance: 0.1, appearanceHistogram: compactHistogram(histogram(32)), shapeSimilarity: 0.95,
}

test('confidence reflects size, appearance, shape and contrast-relative matching', () => {
  const baseline = detectionConfidence(candidate, reference, [])
  assert.ok(detectionConfidence({ ...candidate, distance: 0.3 }, reference, []) < baseline)
  assert.ok(detectionConfidence({ ...candidate, width: 50 }, reference, []) < baseline)
  assert.ok(detectionConfidence({ ...candidate, shapeSimilarity: 0.4 }, reference, []) < baseline)
  assert.equal(detectionConfidence({ ...candidate, distance: 0.4, relativeDistance: 0.1 }, reference, []), baseline)
  assert.ok(detectionConfidence({ ...candidate, shapeSimilarity: undefined }, reference, []) <= 100)
})

test('same-image rejected examples lower confidence most for similar candidates', () => {
  const rejections = confidenceRejections([{ features: { width: 40, height: 20, histogram: histogram(32) } }])
  const unrelated = confidenceRejections([{ features: { width: 80, height: 40, histogram: histogram(200) } }])
  assert.ok(detectionConfidence(candidate, reference, rejections) < detectionConfidence(candidate, reference, unrelated))
  assert.ok(detectionConfidence(candidate, reference, unrelated) <= detectionConfidence(candidate, reference, []))
})

test('review candidates are capped by confidence while preserving the reference spore', () => {
  const detections = [
    { id: 'reference-spore' },
    ...Array.from({ length: MAX_REVIEW_MATCHES + 2 }, (_, index) => ({
      id: `match-${index}`,
      confidence: index,
      distance: 0.5,
    })),
  ]
  const selected = limitReviewCandidates(detections)
  assert.equal(selected.length, MAX_REVIEW_MATCHES + 1)
  assert.equal(selected[0].id, 'reference-spore')
  assert.equal(selected[1].id, 'match-51')
  assert.equal(selected.at(-1).id, 'match-2')
  assert.deepEqual(
    limitReviewCandidates([{ id: 'without-appearance', confidence: 90 }, { id: 'with-appearance', confidence: 90, distance: 0.2 }])
      .map(({ id }) => id),
    ['with-appearance', 'without-appearance'],
  )
})

test('set dimensions use calibrated units and influence matching size and box shape', () => {
  assert.equal(setDimensionProfile([]), undefined)
  const profile = setDimensionProfile([{ length: 4, width: 2 }, { length: 4.1, width: 2 }])
  const matching = detectionConfidence(candidate, reference, [], profile, 10)
  const wrongSize = detectionConfidence(candidate, reference, [], profile, 20)
  const differentShape = detectionConfidence({ ...candidate, height: 30 }, reference, [], profile, 10)
  assert.ok(matching > wrongSize)
  assert.ok(matching > differentShape)
  assert.equal(detectionConfidence(candidate, reference, [], profile, undefined), detectionConfidence(candidate, reference, []))
})

test('outline similarity recognizes scaled, rotated outlines and distinguishes different shapes', () => {
  const ellipse = Array.from({ length: 48 }, (_, index) => ({ x: 20 * Math.cos(index * Math.PI / 24), y: 10 * Math.sin(index * Math.PI / 24) }))
  const rotated = ellipse.map(({ x, y }) => ({ x: 100 - 3 * y, y: 50 + 3 * x }))
  const square = [{ x: -15, y: -15 }, { x: 15, y: -15 }, { x: 15, y: 15 }, { x: -15, y: 15 }]
  const profile = normalizedShapeProfile(ellipse)
  assert.ok(shapeProfileSimilarity(profile, normalizedShapeProfile(rotated)) > 0.99)
  assert.ok(shapeProfileSimilarity(profile, normalizedShapeProfile(square)) < 0.9)
  const setProfile = combineShapeProfiles(profile, [normalizedShapeProfile(square)])
  assert.ok(shapeProfileSimilarity(setProfile, normalizedShapeProfile(square)) > shapeProfileSimilarity(profile, normalizedShapeProfile(square)))
  assert.deepEqual(combineShapeProfiles(profile, []), profile)
  assert.equal(normalizedShapeProfile([]), undefined)
})
