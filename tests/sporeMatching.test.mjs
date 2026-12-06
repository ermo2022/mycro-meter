import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const cv = await require('../vendor/opencv.js')

const source = readFileSync(new URL('../src/sporeMatching.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const module = { exports: {} }
const geometrySource = readFileSync(new URL('../src/boxGeometry.ts', import.meta.url), 'utf8')
const geometryModule = { exports: {} }
new Function('module', 'exports', ts.transpileModule(geometrySource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(geometryModule, geometryModule.exports)
let imagePixels
let illuminationCorrections = 0
let combinedMasks = 0
const detectionCv = new Proxy(cv, {
  get(target, name) {
    if (name === 'imread') return (canvas) => cv.matFromArray(canvas.height, canvas.width, cv.CV_8UC4, imagePixels)
    if (name === 'subtract') return (...args) => { illuminationCorrections += 1; return target.subtract(...args) }
    if (name === 'bitwise_or') return (...args) => { combinedMasks += 1; return target.bitwise_or(...args) }
    return target[name]
  },
})
const dependencies = (name) => {
  if (name === './boxGeometry') return geometryModule.exports
  if (name === './objectDetection') return { loadOpenCv: async () => detectionCv }
  if (name === './referenceFeatures') return referenceModule.exports
  if (name === './outlineShape') return shapeModule.exports
  if (name === './detectionConfidence') return confidenceModule.exports
  return {}
}
const confidenceModule = { exports: {} }
new Function('module', 'exports', ts.transpileModule(readFileSync(new URL('../src/detectionConfidence.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(confidenceModule, confidenceModule.exports)
const shapeModule = { exports: {} }
new Function('module', 'exports', ts.transpileModule(readFileSync(new URL('../src/outlineShape.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(shapeModule, shapeModule.exports)
const referenceModule = { exports: {} }
new Function('require', 'module', 'exports', ts.transpileModule(
  readFileSync(new URL('../src/referenceFeatures.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  },
).outputText)(dependencies, referenceModule, referenceModule.exports)
new Function('require', 'module', 'exports', outputText)(dependencies, module, module.exports)
const { areaGroup, appearanceSimilarityPercent, bhattacharyyaDistance, findMatchingSpores, matchSporePixels, isSporeMatch, overlapsReference, watershedSegments, DIRECT_LIMITS, WATERSHED_LIMITS, DEFAULT_CANDIDATE_PREPROCESSING } = module.exports

test('appearance similarity converts histogram distance to a bounded percentage', () => {
  assert.equal(appearanceSimilarityPercent(0), 100)
  assert.equal(appearanceSimilarityPercent(0.237), 76)
  assert.equal(appearanceSimilarityPercent(1), 0)
  assert.equal(appearanceSimilarityPercent(-0.001), 100)
  assert.equal(appearanceSimilarityPercent(1.001), 0)
})

test('review tiles show appearance scores and keep their initial confidence order', () => {
  const reviewModule = { exports: {} }
  const reviewSource = readFileSync(new URL('../src/DetectionReviewDialog.tsx', import.meta.url), 'utf8')
  const reviewAst = ts.createSourceFile('DetectionReviewDialog.tsx', reviewSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const helperNames = ['compareReviewCandidates', 'initialReviewOrder', 'detectionsInReviewOrder']
  const helpers = helperNames.map(name => {
    const declaration = reviewAst.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name)
    assert.ok(declaration, `Expected ${name} helper`)
    return declaration.getText(reviewAst)
  })
  const { outputText: helperOutput } = ts.transpileModule(helpers.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  const orderHelpers = new Function('appearanceSimilarityPercent', `${helperOutput}; return { initialReviewOrder, detectionsInReviewOrder }`)(
    appearanceSimilarityPercent,
  )
  const reviewJs = ts.transpileModule(reviewSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const reviewRequire = (name) => {
    if (name === './sporeMatching') return module.exports
    if (name === './boxGeometry') return geometryModule.exports
    return require(name)
  }
  new Function('require', 'module', 'exports', reviewJs)(reviewRequire, reviewModule, reviewModule.exports)
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const box = { centerX: 10, centerY: 10, width: 10, height: 5, angle: 0 }
  const detections = [
    { ...box, id: 'reference-spore' },
    { ...box, id: 'match-1', distance: 0.24, relativeDistance: 0.1, confidence: 83 },
    { ...box, id: 'match-2', distance: 0 },
    { ...box, id: 'match-3', confidence: 95 },
    { ...box, id: 'match-4', confidence: 83, distance: 0.104 },
    { ...box, id: 'match-5', confidence: 0 },
    { ...box, id: 'match-6', confidence: 83, distance: 0.1 },
  ]
  const render = (items) => renderToStaticMarkup(React.createElement(reviewModule.exports.DetectionReviewDialog, {
    image: {}, imageSize: { x: 100, y: 100 },
    detections: items,
    busy: false, editing: false,
    translate: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => String(values[name])),
    formatDimensions: () => '10 × 5',
    onRemove: async () => true, onEdit() {}, onCancel() {}, onAccept() {},
  }))
  const html = render(detections)
  assert.match(html, /not a calibrated probability/)
  assert.match(html, /Estimated confidence: 83%/)
  assert.match(html, /Appearance match: 76%/)
  assert.match(html, /Contrast-relative match: 90%/)
  assert.match(html, /Appearance match: 100%/)
  assert.equal((html.match(/Appearance match: \d+%/g) ?? []).length, 4)
  assert.equal((html.match(/Contrast-relative match: \d+%/g) ?? []).length, 1)
  const order = (content) => [...content.matchAll(/aria-label="Edit box for ([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(order(html), ['Reference spore', 'Spore 3', 'Spore 4', 'Spore 6', 'Spore 1', 'Spore 5', 'Spore 2'])
  const rescored = detections.map((detection) => detection.id === 'match-3' ? { ...detection, confidence: 10 } : detection)
  const reviewOrder = orderHelpers.initialReviewOrder(detections)
  const stableOrder = (items) => orderHelpers.detectionsInReviewOrder(items, reviewOrder)
  assert.deepEqual(stableOrder(rescored).map(({ detection }) => detection.id), reviewOrder.map(({ id }) => id))
  const afterReject = stableOrder(rescored.filter((detection) => detection.id !== 'match-3'))
  assert.deepEqual(afterReject.map(({ detection }) => detection.id), ['reference-spore', 'match-4', 'match-6', 'match-1', 'match-5', 'match-2'])
  assert.deepEqual(afterReject.map(({ index }) => index), [0, 4, 6, 1, 5, 2])
})

test('full-image matching excludes the golden spore but keeps an identical nearby spore', async () => {
  const width = 240
  const height = 140
  imagePixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = [60, 180].some((centerX) => ((x - centerX) / 24) ** 2 + ((y - 70) / 12) ** 2 <= 1)
      const offset = (y * width + x) * 4
      imagePixels.fill(inside ? 40 : 220, offset, offset + 3)
      imagePixels[offset + 3] = 255
    }
  }
  const rgba = cv.matFromArray(height, width, cv.CV_8UC4, imagePixels)
  const gray = new cv.Mat()
  const rect = { centerX: 60.5, centerY: 70.5, width: 48, height: 24, angle: 0 }
  const originalDocument = globalThis.document
  globalThis.document = { createElement: () => ({ getContext: () => ({ drawImage() {} }) }) }
  try {
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
    const patch = referenceModule.exports.extractPatch(cv, gray, rect)
    let features
    try {
      features = referenceModule.exports.analyzeReferencePatch(cv, patch)
    } finally {
      patch.delete()
    }
    const reference = { ...features, width: rect.width, height: rect.height, q: rect.width / rect.height }
    const image = { naturalWidth: width, naturalHeight: height }
    illuminationCorrections = 0
    combinedMasks = 0
    const baseline = await findMatchingSpores(image, reference, { ...rect, centerX: -100 })
    assert.equal(baseline.matches.length, 2)
    const result = await findMatchingSpores(image, reference, rect)
    assert.equal(result.matches.length, 1, JSON.stringify(result))
    assert.ok(Math.abs(result.matches[0].centerX - 180.5) < 2)
    assert.deepEqual(DEFAULT_CANDIDATE_PREPROCESSING, { mask: 'adaptive', correctIllumination: true })
    assert.equal(illuminationCorrections, 2)
    assert.equal(combinedMasks, 0)
    assert.deepEqual(result, matchSporePixels(cv, rgba, reference, rect, 1, undefined, { mask: 'adaptive', correctIllumination: true }))
    const events = []
    const traced = matchSporePixels(cv, rgba, reference, rect, 1, event => events.push(event), DEFAULT_CANDIDATE_PREPROCESSING)
    assert.deepEqual(traced, result)
    assert.ok(events.some(event => event.stage === 'evaluated'))
  } finally {
    rgba.delete()
    gray.delete()
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})

test('reference overlap excludes the reference and partial overlaps in source-image coordinates', () => {
  const reference = { centerX: 100, centerY: 100, width: 40, height: 20, angle: 0 }
  assert.equal(overlapsReference(reference, reference, 1), true)
  assert.equal(overlapsReference({ ...reference, width: 50, height: 30 }, reference, 1), true)
  assert.equal(overlapsReference({ ...reference, centerX: 135 }, reference, 1), true)
  assert.equal(overlapsReference({ ...reference, centerX: 150 }, reference, 1), false)
  assert.equal(overlapsReference({ ...reference, centerX: 50, centerY: 50, width: 20, height: 10 }, reference, 0.5), true)
  assert.equal(overlapsReference({ ...reference, centerX: 75, centerY: 50, width: 20, height: 10 }, reference, 0.5), false)
})

test('reference overlap uses rotated boxes, not their axis-aligned bounds', () => {
  const reference = { centerX: 100, centerY: 100, width: 40, height: 4, angle: 45 }
  assert.equal(overlapsReference({ ...reference, angle: -45 }, reference, 1), true)
  assert.equal(overlapsReference({ ...reference, centerY: 110 }, reference, 1), false)
})

test('watershedSegments splits two touching spores into image-coordinate contours', () => {
  const width = 80
  const height = 50
  const data = new Uint8Array(width * height).fill(220)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (Math.hypot(x - 28, y - 25) <= 12 || Math.hypot(x - 50, y - 25) <= 12) data[y * width + x] = 40
    }
  }
  const gray = cv.matFromArray(height, width, cv.CV_8UC1, data)
  const binary = new cv.Mat()
  const contours = new cv.MatVector()
  const hierarchy = new cv.Mat()
  try {
    cv.threshold(gray, binary, 128, 255, cv.THRESH_BINARY_INV)
    cv.findContours(binary, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
    assert.equal(contours.size(), 1)
    const blob = contours.get(0)
    const segments = watershedSegments(cv, gray, blob)
    blob.delete()
    assert.equal(segments.length, 2)
    const centers = segments.map((segment) => {
      const rect = cv.boundingRect(segment)
      const area = cv.contourArea(segment)
      segment.delete()
      assert.ok(area > Math.PI * 12 ** 2 * 0.7, `area ${area}`)
      return rect.x + rect.width / 2
    }).sort((a, b) => a - b)
    assert.ok(Math.abs(centers[0] - 28) < 3 && Math.abs(centers[1] - 50) < 3, `centers ${centers}`)
  } finally {
    gray.delete()
    binary.delete()
    contours.delete()
    hierarchy.delete()
  }
})

test('partial valley splitting falls back without duplicating matches or votes', () => {
  const rgba = new cv.Mat(120, 160, cv.CV_8UC4, new cv.Scalar(40, 40, 40, 255))
  const mask = new cv.Mat(120, 160, cv.CV_8UC1, new cv.Scalar(0))
  const cluster = cv.matFromArray(12, 1, cv.CV_32SC2, [
    40, 40, 80, 40, 80, 56, 86, 56, 86, 40, 126, 40,
    126, 80, 86, 80, 86, 64, 80, 64, 80, 80, 40, 80,
  ])
  const first = cv.matFromArray(4, 1, cv.CV_32SC2, [40, 40, 80, 40, 80, 80, 40, 80])
  const second = cv.matFromArray(4, 1, cv.CV_32SC2, [86, 40, 126, 40, 126, 80, 86, 80])
  const fragment = cv.matFromArray(4, 1, cv.CV_32SC2, [86, 40, 98, 40, 98, 80, 86, 80])
  const contours = new cv.MatVector()
  const histogram = new Array(256).fill(0)
  histogram[40] = 1
  const reference = { width: 44, height: 40, q: 1.1, area: 1600, histogram, outline: [], polarity: 'dark' }
  const referenceBox = { centerX: 10, centerY: 10, width: 44, height: 40, angle: 0 }
  try {
    contours.push_back(cluster)
    cv.drawContours(mask, contours, 0, new cv.Scalar(255), cv.FILLED)
    const valleySegments = module.exports.splitByConcavityValley(cv, mask, cluster, 5.6, 34)
    try {
      assert.equal(valleySegments.length, 2)
    } finally {
      valleySegments.forEach(segment => segment.delete())
    }
    for (const scenario of [
      { complete: false, minVotes: 1, expected: 2, watershedCalls: 1 },
      { complete: true, minVotes: 1, expected: 2, watershedCalls: 0 },
      { complete: false, minVotes: 2, expected: 0, watershedCalls: 1 },
    ]) {
      let thresholdCalls = 0
      let watershedCalls = 0
      let extractingValleySegments = false
      const tracked = new Proxy(cv, {
        get(target, name) {
          if (name === 'adaptiveThreshold') return (source, destination) => {
            destination.create(source.rows, source.cols, cv.CV_8UC1)
            destination.setTo(new cv.Scalar(0))
            if (thresholdCalls++ === 0) mask.copyTo(destination)
          }
          if (name === 'convexityDefects') return (...args) => {
            target.convexityDefects(...args)
            extractingValleySegments = true
          }
          if (name === 'findContours') return (...args) => {
            if (extractingValleySegments) {
              extractingValleySegments = false
              // Simulate a valley cut that either preserves both bodies or damages the second.
              args[1].push_back(first)
              args[1].push_back(scenario.complete ? second : fragment)
              return
            }
            return target.findContours(...args)
          }
          if (name === 'watershed') return (...args) => {
            watershedCalls += 1
            return target.watershed(...args)
          }
          return target[name]
        },
      })
      const result = matchSporePixels(tracked, rgba, reference, referenceBox, 1, undefined, {
        mask: 'adaptive',
        tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 40, multiPipeline: true, minVotes: scenario.minVotes },
      })
      assert.equal(result.matches.length, scenario.expected, JSON.stringify({ scenario, result }))
      assert.equal(watershedCalls, scenario.watershedCalls)
      assert.equal(result.diagnostics.pipelines[0].splitRejected, scenario.complete ? 0 : 1)
      if (scenario.expected) {
        const centers = result.matches.map(match => match.centerX).sort((a, b) => a - b)
        assert.ok(Math.abs(centers[0] - 60.5) < 5 && Math.abs(centers[1] - 106.5) < 5, JSON.stringify(centers))
      }
    }
  } finally {
    rgba.delete()
    mask.delete()
    cluster.delete()
    first.delete()
    second.delete()
    fragment.delete()
    contours.delete()
  }
})

test('ensemble votes count distinct pipelines rather than duplicate contours', () => {
  const rgba = new cv.Mat(120, 160, cv.CV_8UC4, new cv.Scalar(40, 40, 40, 255))
  const contour = cv.matFromArray(4, 1, cv.CV_32SC2, [40, 40, 80, 40, 80, 80, 40, 80])
  const histogram = new Array(256).fill(0)
  histogram[40] = 1
  const reference = { width: 40, height: 40, q: 1, area: 1600, histogram, outline: [], polarity: 'dark' }
  const referenceBox = { centerX: 10, centerY: 10, width: 40, height: 40, angle: 0 }
  try {
    for (const scenario of [
      { counts: [4, 0, 0, 0], minVotes: 1, expected: 1 },
      { counts: [4, 0, 0, 0], minVotes: 2, expected: 0 },
      { counts: [2, 0, 0, 2], minVotes: 2, expected: 1 },
      { counts: [2, 0, 0, 2], minVotes: 3, expected: 0 },
      { counts: [1, 1, 1, 1], minVotes: 4, expected: 1 },
      { counts: [1, 0, 0, 0], minVotes: 2, expected: 1, relativeContrast: true },
    ]) {
      let pipeline = 0
      const tracked = new Proxy(cv, {
        get(target, name) {
          if (name === 'findContours') return (...args) => {
            if (args[3] === cv.RETR_LIST) {
              for (let index = 0; index < scenario.counts[pipeline]; index += 1) args[1].push_back(contour)
              pipeline += 1
              return
            }
            return target.findContours(...args)
          }
          return target[name]
        },
      })
      const options = {
        mask: 'adaptive',
        tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 20, multiPipeline: true, minVotes: scenario.minVotes, relativeContrast: scenario.relativeContrast },
      }
      const result = matchSporePixels(tracked, rgba, reference, referenceBox, 1, undefined, options)
      assert.equal(pipeline, 4)
      assert.equal(result.matches.length, scenario.expected, JSON.stringify({ scenario, result }))
      const { diagnostics } = result
      assert.equal(diagnostics.minVotes, scenario.minVotes)
      assert.deepEqual(diagnostics.pipelines.map(path => path.generated), scenario.counts)
      assert.deepEqual(diagnostics.pipelines.map(path => path.votingGroups), scenario.counts.map(count => count ? 1 : 0))
      assert.equal(diagnostics.groups.length, 1)
      assert.equal(diagnostics.groups[0].pipelines.length, scenario.counts.filter(count => count > 0).length)
      assert.equal(diagnostics.groups[0].outcome, scenario.relativeContrast ? 'tentative' : scenario.expected ? 'accepted' : 'rejected')
      if (!scenario.expected) assert.deepEqual(result.rejectedOutlines, [[
        { x: 40.5, y: 40.5 }, { x: 80.5, y: 40.5 }, { x: 80.5, y: 80.5 }, { x: 40.5, y: 80.5 },
      ]])
      pipeline = 0
      const events = []
      const traced = matchSporePixels(tracked, rgba, reference, referenceBox, 1, event => events.push(event), options)
      assert.deepEqual(traced, result, JSON.stringify(scenario))
      assert.equal(pipeline, 4)
      assert.equal(events.filter(event => event.stage === 'evaluated').length, scenario.counts.reduce((sum, count) => sum + count, 0))
      assert.ok(events.every(event => diagnostics.pipelines.some(path => path.name === event.pipeline)))
    }
  } finally {
    rgba.delete()
    contour.delete()
  }
})

test('pipeline diagnostics distinguish rejection gates without an observer', () => {
  const rgba = new cv.Mat(180, 260, cv.CV_8UC4, new cv.Scalar(40, 40, 40, 255))
  const rectangle = (x, y, width, height) => cv.matFromArray(4, 1, cv.CV_32SC2, [
    x, y, x + width, y, x + width, y + height, x, y + height,
  ])
  const contours = [
    rectangle(0, 40, 40, 40),
    rectangle(10, 100, 10, 10),
    rectangle(100, 40, 80, 20),
    rectangle(40, 100, 40, 40),
    rectangle(200, 40, 40, 40),
    rectangle(40, 40, 40, 40),
  ]
  const brightPatch = rgba.roi(new cv.Rect(40, 100, 41, 41))
  brightPatch.setTo(new cv.Scalar(220, 220, 220, 255))
  brightPatch.delete()
  const histogram = new Array(256).fill(0)
  histogram[40] = 1
  const reference = { width: 40, height: 40, q: 1, area: 1600, histogram, outline: [], polarity: 'dark' }
  const referenceBox = { centerX: 220.5, centerY: 60.5, width: 40, height: 40, angle: 0 }
  const tracked = new Proxy(cv, {
    get(target, name) {
      if (name === 'findContours') return (...args) => {
        if (args[3] === cv.RETR_LIST) {
          contours.forEach(contour => args[1].push_back(contour))
          return
        }
        return target.findContours(...args)
      }
      return target[name]
    },
  })
  try {
    const result = matchSporePixels(tracked, rgba, reference, referenceBox, 1, undefined, {
      mask: 'adaptive',
      tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 20, multiPipeline: true },
    })
    assert.equal(result.matches.length, 1)
    for (const pipeline of result.diagnostics.pipelines) {
      assert.deepEqual({ ...pipeline, name: undefined }, {
        name: undefined, generated: 6, frameRejected: 1, areaRejected: 1,
        geometryRejected: 2, appearanceRejected: 1, shapeRejected: 0, splitRejected: 0, votingGroups: 1,
      })
    }
  } finally {
    rgba.delete()
    contours.forEach(contour => contour.delete())
  }
})

test('final boxes obey both reference-side limits, including rotated and downscaled ensemble proposals', () => {
  const histogram = new Array(256).fill(0)
  histogram[40] = 1
  const reference = { width: 80, height: 40, q: 2, area: 3200, histogram, outline: [], polarity: 'dark' }
  for (const { scale, multiPipeline, rotated } of [
    { scale: 1, multiPipeline: false, rotated: false },
    { scale: 0.5, multiPipeline: true, rotated: true },
  ]) {
    const rgba = new cv.Mat(300 * scale, 300 * scale, cv.CV_8UC4, new cv.Scalar(40, 40, 40, 255))
    const referenceBox = { centerX: -100, centerY: -100, width: rotated ? 40 : 80, height: rotated ? 80 : 40, angle: rotated ? 90 : 0 }
    try {
      for (const [length, width, expected] of [[160, 80, 0], [162, 80, 0], [160, 82, 0]]) {
        // A sparse L-shaped contour passes area, Q and appearance despite its large box.
        const points = [60, 60, 60 + length, 60, 60 + length, 70, 70, 70, 70, 60 + width, 60, 60 + width]
        const coordinates = []
        for (let index = 0; index < points.length; index += 2) {
          coordinates.push(...(rotated ? [300 - points[index + 1], points[index]] : [points[index], points[index + 1]]).map(value => value * scale))
        }
        const contour = cv.matFromArray(6, 1, cv.CV_32SC2, coordinates)
        const tracked = new Proxy(cv, {
          get(target, name) {
            if (name === 'findContours') return (...args) => {
              if (args[3] === cv.RETR_LIST) {
                args[1].push_back(contour)
                return
              }
              return target.findContours(...args)
            }
            return target[name]
          },
        })
        try {
          const events = []
          const result = matchSporePixels(tracked, rgba, reference, referenceBox, scale, event => events.push(event), {
            mask: 'adaptive',
            tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 45, multiPipeline, relativeContrast: true },
          })
          assert.equal(result.matches.length, expected, JSON.stringify({ scale, length, width, result }))
          assert.equal(events.filter(event => event.reason === 'referenceDimensions').length, expected ? 0 : multiPipeline ? 4 : 1)
          if (!expected) {
            assert.ok(result.rejectedOutlines.length > 0)
            assert.ok(!events.some(event => event.stage === 'evaluated'))
            if (multiPipeline) assert.ok(result.diagnostics.pipelines.every(path => path.geometryRejected === 1 && path.votingGroups === 0))
          }
        } finally {
          contour.delete()
        }
      }
    } finally {
      rgba.delete()
    }
  }
})

test('bhattacharyyaDistance is 0 for identical and 1 for disjoint histograms', () => {
  assert.equal(bhattacharyyaDistance(cv, [0.5, 0.5, 0], [0.5, 0.5, 0]), 0)
  assert.equal(bhattacharyyaDistance(cv, [1, 0], [0, 1]), 1)
})

test('areaGroup applies hard filters and splits direct matches from clusters', () => {
  assert.equal(areaGroup(59, 100), 'reject')
  assert.equal(areaGroup(65, 100), 'reject')
  assert.equal(areaGroup(70, 100), 'direct')
  assert.equal(areaGroup(130, 100), 'direct')
  assert.equal(areaGroup(131, 100), 'cluster')
  assert.equal(areaGroup(400, 100), 'cluster')
  assert.equal(areaGroup(401, 100), 'reject')
  assert.equal(areaGroup(125, 100, WATERSHED_LIMITS), 'cluster')
})

test('isSporeMatch requires both histogram similarity and aspect ratio', () => {
  const reference = { q: 2 }
  assert.equal(isSporeMatch(2.3, 0.2, reference, DIRECT_LIMITS), true)
  assert.equal(isSporeMatch(2.5, 0.2, reference, DIRECT_LIMITS), false)
  assert.equal(isSporeMatch(2, 0.3, reference, DIRECT_LIMITS), false)
  assert.equal(isSporeMatch(2.35, 0.2, reference, WATERSHED_LIMITS), false)
  assert.equal(isSporeMatch(2.35, 0.2, reference, DIRECT_LIMITS), true)
})

function matchingFixture(secondRadius = 24) {
  const width = 240
  const height = 140
  const pixels = new Uint8Array(width * height * 4)
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const inside = ((column - 60) / 24) ** 2 + ((row - 70) / 12) ** 2 <= 1 ||
        ((column - 180) / secondRadius) ** 2 + ((row - 70) / 12) ** 2 <= 1
      const offset = (row * width + column) * 4
      pixels.fill(inside ? 40 : 220, offset, offset + 3)
      pixels[offset + 3] = 255
    }
  }
  const rgba = cv.matFromArray(height, width, cv.CV_8UC4, pixels)
  const gray = new cv.Mat()
  const rect = { centerX: 60.5, centerY: 70.5, width: 48, height: 24, angle: 0 }
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
  const patch = referenceModule.exports.extractPatch(cv, gray, rect)
  try {
    const features = referenceModule.exports.analyzeReferencePatch(cv, patch, rect.height * 0.02)
    return { rgba, rect, reference: { ...features, width: rect.width, height: rect.height, q: 2 } }
  } finally {
    gray.delete()
    patch.delete()
  }
}

function histogramForBox(rgba, box, scale = 1) {
  const gray = new cv.Mat()
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
  const patch = referenceModule.exports.extractPatch(cv, gray, {
    ...box, centerX: box.centerX * scale, centerY: box.centerY * scale, width: box.width * scale, height: box.height * scale,
  })
  try {
    return referenceModule.exports.analyzeReferencePatch(cv, patch).histogram
  } finally {
    gray.delete()
    patch.delete()
  }
}

test('worker matching reads raw canvas pixels without DOM APIs and preserves detection results', async () => {
  const { rgba, rect, reference } = matchingFixture()
  const workerSource = ts.transpileModule(
    readFileSync(new URL('../src/sporeMatching.worker.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText
  const workerDependencies = name => name === './sporeMatching' ? module.exports : dependencies(name)
  try {
    for (const multiPipeline of [false, true]) {
      let response
      let closed = 0
      const worker = { cv: Promise.resolve(cv), postMessage(value) { response = structuredClone(value) } }
      const bitmap = { width: rgba.cols, height: rgba.rows, close() { closed += 1 } }
      class OffscreenCanvas {
        constructor(width, height) { this.width = width; this.height = height }
        getContext() {
          return {
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(rgba.data) }),
          }
        }
      }
      new Function('require', 'exports', 'self', 'OffscreenCanvas', workerSource)(
        workerDependencies, {}, worker, OffscreenCanvas,
      )
      const tuning = { ...module.exports.DEFAULT_MATCHING_SETTINGS, multiPipeline }
      await worker.onmessage({ data: { image: bitmap, reference, referenceBox: rect, tuning } })
      assert.equal(response.error, undefined)
      assert.deepEqual(response.result, matchSporePixels(cv, rgba, reference, rect, 1, undefined, {
        ...DEFAULT_CANDIDATE_PREPROCESSING, tuning,
      }))
      assert.ok(response.result.matches.some(match => Math.abs(match.centerX - 180.5) < 2))
      assert.equal(closed, 1, 'release transferred bitmap after matching')
      const rejections = [{ box: { ...rect, centerX: 180.5 }, features: reference }]
      await worker.onmessage({ data: { image: bitmap, reference, referenceBox: rect, tuning, rejections } })
      assert.equal(response.error, undefined)
      assert.equal(response.result.matches.length, 0, 'worker preserves rejected source-image locations')
    }

    let response
    let closed = 0
    const worker = { cv: Promise.resolve(cv), postMessage(value) { response = value } }
    new Function('require', 'exports', 'self', 'OffscreenCanvas', workerSource)(
      workerDependencies, {}, worker, class { getContext() { return null } },
    )
    await worker.onmessage({ data: {
      image: { width: 240, height: 140, close() { closed += 1 } },
      reference, referenceBox: rect, tuning: module.exports.DEFAULT_MATCHING_SETTINGS,
    } })
    assert.deepEqual(response, { error: 'Canvas is unavailable' })
    assert.equal(closed, 1, 'release bitmap on worker failure')
  } finally {
    rgba.delete()
  }
})

test('independent edge proposals survive missing intensity masks and retain source coordinates', () => {
  const { rgba, rect, reference } = matchingFixture()
  const reduced = new cv.Mat()
  let denoisingCalls = 0
  const thresholds = []
  const tracked = new Proxy(cv, {
    get(target, name) {
      if (name === 'adaptiveThreshold') return (source, destination, maximum, method, polarity, block, offset) => {
        thresholds.push({ polarity, block, offset })
        destination.create(source.rows, source.cols, cv.CV_8UC1)
        destination.setTo(new cv.Scalar(0))
      }
      if (name === 'fastNlMeansDenoising') return (...args) => {
        denoisingCalls += 1
        return target.fastNlMeansDenoising(...args)
      }
      return target[name]
    },
  })
  try {
    cv.resize(rgba, reduced, new cv.Size(rgba.cols / 2, rgba.rows / 2), 0, 0, cv.INTER_AREA)
    const options = {
      mask: 'adaptive',
      tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 45, multiPipeline: true, minVotes: 1 },
    }
    const events = []
    matchSporePixels(tracked, reduced, reference, rect, 0.5, event => events.push(event), options)
    const referenceOutline = events.find(event => event.pipeline === 'Edge outlines' && event.stage === 'generated' && event.box.centerX < 100)
    assert.ok(referenceOutline)
    const compatibleReference = { ...reference, histogram: histogramForBox(reduced, referenceOutline.box, 0.5) }
    denoisingCalls = 0
    thresholds.length = 0
    const result = matchSporePixels(tracked, reduced, compatibleReference, rect, 0.5, undefined, options)
    assert.equal(denoisingCalls, 1)
    assert.equal(thresholds.length, 3)
    assert.ok(thresholds[1].block < thresholds[0].block)
    assert.equal(thresholds[1].offset, thresholds[0].offset - 2)
    assert.equal(result.matches.length, 1, JSON.stringify(result.diagnostics))
    assert.ok(Math.abs(result.matches[0].centerX - 180.5) <= 2)
    assert.ok(Math.abs(result.matches[0].centerY - 70.5) <= 2)
    assert.deepEqual(result.diagnostics.groups.map(group => group.pipelines), [['Edge outlines']])
  } finally {
    rgba.delete()
    reduced.delete()
  }
})

test('single-pipeline matching is the default and skips ensemble filters regardless of vote count', () => {
  const { rgba, rect, reference } = matchingFixture()
  const defaults = module.exports.DEFAULT_MATCHING_SETTINGS
  const calls = { thresholds: 0, bilateral: 0, denoising: 0 }
  const tracked = new Proxy(cv, {
    get(target, name) {
      if (name === 'adaptiveThreshold') return (...args) => { calls.thresholds += 1; return target.adaptiveThreshold(...args) }
      if (name === 'bilateralFilter') return (...args) => { calls.bilateral += 1; return target.bilateralFilter(...args) }
      if (name === 'fastNlMeansDenoising') return (...args) => { calls.denoising += 1; return target.fastNlMeansDenoising(...args) }
      return target[name]
    },
  })
  try {
    for (const tuning of [undefined, defaults, { ...defaults, multiPipeline: false, minVotes: 4 }]) {
      calls.thresholds = 0
      calls.bilateral = 0
      calls.denoising = 0
      const options = { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning }
      const result = matchSporePixels(tracked, rgba, reference, rect, 1, undefined, options)
      assert.equal(result.matches.length, 1)
      assert.equal(result.diagnostics, undefined)
      assert.deepEqual(calls, { thresholds: 1, bilateral: 0, denoising: 0 })
      assert.deepEqual(result, matchSporePixels(cv, rgba, reference, rect, 1, () => {}, options))
    }
  } finally {
    rgba.delete()
  }
})

test('NL-means retains processing resolution and a complementary adaptive neighborhood', () => {
  const width = 1800
  const height = 40
  const rgba = new cv.Mat(height, width, cv.CV_8UC4, new cv.Scalar(40, 40, 40, 255))
  const histogram = new Array(256).fill(0)
  histogram[40] = 1
  const reference = { width: 20, height: 20, q: 1, area: 400, histogram, outline: [], polarity: 'dark' }
  const referenceBox = { centerX: -100, centerY: -100, width: 20, height: 20, angle: 0 }
  const calls = []
  const tracked = new Proxy(cv, {
    get(target, name) {
      if (name === 'fastNlMeansDenoising') return (source, destination, strength, templateWindow, searchWindow) => {
        calls.push({ width: source.cols, height: source.rows, strength, templateWindow, searchWindow })
        source.copyTo(destination)
      }
      return target[name]
    },
  })
  try {
    matchSporePixels(tracked, rgba, reference, referenceBox, 1, undefined, {
      mask: 'adaptive',
      correctIllumination: false,
      tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 20, multiPipeline: true, minVotes: 4 },
    })
    assert.deepEqual(calls, [{
      width,
      height,
      strength: 8,
      templateWindow: 7,
      searchWindow: 21,
    }])
  } finally {
    rgba.delete()
  }
})

test('tuned matching returns copied contours in source coordinates after downscaling', () => {
  const { rgba, rect, reference } = matchingFixture()
  const reduced = new cv.Mat()
  try {
    cv.resize(rgba, reduced, new cv.Size(120, 70), 0, 0, cv.INTER_AREA)
    const trace = []
    const options = {
      ...DEFAULT_CANDIDATE_PREPROCESSING, tuning: { smoothing: 2, sensitivity: 5, sizeTolerance: 30 },
    }
    matchSporePixels(cv, reduced, reference, rect, 0.5, event => trace.push(event), options)
    const candidate = trace.find(event => event.stage === 'evaluated' && event.box.centerX > 150)
    assert.ok(candidate)
    const compatibleReference = { ...reference, histogram: histogramForBox(reduced, candidate.box, 0.5) }
    const result = matchSporePixels(cv, reduced, compatibleReference, rect, 0.5, undefined, options)
    assert.equal(result.matches.length, 1, JSON.stringify(trace))
    const outline = result.matches[0].outline
    assert.ok(outline.length > 8)
    assert.ok(outline.every(point => point.x > 150 && point.x < 210 && point.y > 50 && point.y < 90))
    assert.ok(outline.some(point => point.x > 195))
    assert.ok(Array.isArray(result.rejectedOutlines))
  } finally {
    reduced.delete()
    rgba.delete()
  }
})

test('size tolerance admits a larger elliptical body and exposes rejected outlines', () => {
  const { rgba, rect, reference } = matchingFixture(28)
  try {
    const options = { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning: { smoothing: 2, sensitivity: 5, sizeTolerance: 5 } }
    const strict = matchSporePixels(cv, rgba, reference, rect, 1, undefined, options)
    const trace = []
    const relaxedOptions = {
      ...options, tuning: { ...options.tuning, sizeTolerance: 60 },
    }
    matchSporePixels(cv, rgba, reference, rect, 1, event => trace.push(event), relaxedOptions)
    const candidate = trace.find(event => event.stage === 'evaluated' && event.box.centerX > 150)
    assert.ok(candidate)
    const compatibleReference = { ...reference, histogram: histogramForBox(rgba, candidate.box) }
    const relaxed = matchSporePixels(cv, rgba, compatibleReference, rect, 1, undefined, relaxedOptions)
    const compatibleStrict = matchSporePixels(cv, rgba, compatibleReference, rect, 1, undefined, options)
    assert.equal(compatibleStrict.matches.length, 0)
    assert.equal(strict.matches.length, 0)
    assert.ok(strict.rejectedOutlines.some(outline => outline.some(point => point.x > 180)))
    assert.equal(relaxed.matches.length, 1, JSON.stringify(trace))
    assert.ok(relaxed.matches[0].q > 2)
  } finally {
    rgba.delete()
  }
})

test('smoothing and boundary sliders control Gaussian scale and polarity-aware thresholds', () => {
  const { rgba, rect, reference } = matchingFixture()
  const calls = { sigmas: [], offsets: [] }
  const tracked = new Proxy(cv, {
    get(target, name) {
      if (name === 'GaussianBlur') return (...args) => { calls.sigmas.push(args[3]); return target.GaussianBlur(...args) }
      if (name === 'adaptiveThreshold') return (...args) => { calls.offsets.push(args[6]); return target.adaptiveThreshold(...args) }
      return target[name]
    },
  })
  try {
    const options = { mask: 'adaptive', tuning: { smoothing: 8, sensitivity: 9, sizeTolerance: 30 } }
    matchSporePixels(tracked, rgba, reference, rect, 1, undefined, options)
    assert.ok(calls.sigmas.includes(reference.height * 0.08))
    assert.equal(calls.offsets.at(-1), 1)
    matchSporePixels(tracked, rgba, { ...reference, polarity: 'bright' }, rect, 1, undefined, options)
    assert.equal(calls.offsets.at(-1), 9)
    calls.sigmas.length = 0
    matchSporePixels(tracked, rgba, reference, rect, 1, undefined, { ...options, tuning: { ...options.tuning, smoothing: 0 } })
    assert.ok(!calls.sigmas.includes(reference.height * 0.08))
    for (const [polarity, expected] of [['dark', [1, -1, -1]], ['bright', [9, 11, 11]]]) {
      calls.offsets.length = 0
      matchSporePixels(tracked, rgba, { ...reference, polarity }, rect, 1, undefined, {
        ...options, tuning: { ...options.tuning, multiPipeline: true },
      })
      assert.deepEqual(calls.offsets, expected)
    }
  } finally {
    rgba.delete()
  }
})

test('multi-pipeline keeps shape-tolerant proposals as reviewable recoveries', () => {
  const rgba = new cv.Mat(160, 200, cv.CV_8UC4, new cv.Scalar(40, 40, 40, 255))
  const contour = cv.matFromArray(4, 1, cv.CV_32SC2, [60, 60, 114, 60, 114, 100, 60, 100])
  const histogram = new Array(256).fill(0)
  histogram[40] = 1
  const reference = { width: 40, height: 40, q: 1, area: 1600, histogram, outline: [], polarity: 'dark' }
  const referenceBox = { centerX: 10, centerY: 10, width: 40, height: 40, angle: 0 }
  let pipeline = 0
  const tracked = new Proxy(cv, {
    get(target, name) {
      if (name === 'findContours') return (...args) => {
        if (args[3] === cv.RETR_LIST) {
          if (pipeline++ === 0) args[1].push_back(contour)
          return
        }
        return target.findContours(...args)
      }
      return target[name]
    },
  })
  try {
    const result = matchSporePixels(tracked, rgba, reference, referenceBox, 1, undefined, {
      mask: 'adaptive',
      correctIllumination: false,
      tuning: { smoothing: 0, sensitivity: 5, sizeTolerance: 45, multiPipeline: true, minVotes: 1 },
    })
    assert.equal(result.matches.length, 1)
    assert.equal(result.matches[0].recovery, 'relaxed')
    assert.equal(result.diagnostics.groups[0].outcome, 'accepted')
  } finally {
    rgba.delete()
    contour.delete()
  }
})

test('contrast-relative histograms match brightness shifts without changing the input', () => {
  const { normalizeContrastHistogram } = module.exports
  const histogram = new Array(256).fill(0)
  histogram[40] = 0.3
  histogram[100] = 0.4
  histogram[160] = 0.3
  const shifted = new Array(256).fill(0)
  shifted[70] = 0.3
  shifted[130] = 0.4
  shifted[190] = 0.3
  const original = [...histogram]
  assert.ok(bhattacharyyaDistance(cv, histogram, shifted) > 0.9)
  assert.deepEqual(normalizeContrastHistogram(histogram), normalizeContrastHistogram(shifted))
  assert.deepEqual(histogram, original)
  const flat = new Array(256).fill(0)
  flat[128] = 1
  assert.equal(normalizeContrastHistogram(flat).span, 0)
})

test('initial and reset matching defaults use the reviewed Pluteus settings', () => {
  assert.deepEqual(module.exports.DEFAULT_MATCHING_SETTINGS, {
    smoothing: 2, sensitivity: 5, sizeTolerance: 45, relativeContrast: true, recoverIncompleteRims: true, completeFromShape: true, multiPipeline: false, minVotes: 2,
  })
})

test('rim support distinguishes a mostly supported perimeter from an unsupported hull', () => {
  const { rimBoundarySupport } = module.exports
  const contour = cv.matFromArray(7, 1, cv.CV_32SC2, [10, 10, 50, 10, 50, 50, 10, 50, 10, 30, 11, 30, 11, 10])
  const sparse = cv.matFromArray(6, 1, cv.CV_32SC2, [10, 10, 50, 10, 50, 11, 11, 11, 11, 50, 10, 50])
  const hull = new cv.Mat()
  const sparseHull = new cv.Mat()
  try {
    cv.convexHull(contour, hull)
    cv.convexHull(sparse, sparseHull)
    assert.ok(rimBoundarySupport(cv, contour, hull, 2) >= 0.7)
    assert.ok(rimBoundarySupport(cv, sparse, sparseHull, 1) < 0.7)
  } finally {
    contour.delete()
    sparse.delete()
    hull.delete()
    sparseHull.delete()
  }
})

test('contrast-relative matching is opt-in and flags brightness-shift recoveries', () => {
  const { rgba, rect, reference } = matchingFixture()
  try {
    for (let offset = 0; offset < rgba.data.length; offset += 4) {
      for (let channel = 0; channel < 3; channel += 1) rgba.data[offset + channel] += 30
    }
    const options = { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning: { smoothing: 2, sensitivity: 5, sizeTolerance: 30 } }
    const baseline = matchSporePixels(cv, rgba, reference, rect, 1, undefined, options)
    const enabled = matchSporePixels(cv, rgba, reference, rect, 1, undefined, { ...options, tuning: { ...options.tuning, relativeContrast: true } })
    assert.equal(baseline.matches.length, 0)
    assert.equal(enabled.matches.length, 1)
    assert.equal(enabled.matches[0].recovery, 'contrast')
    assert.ok(enabled.matches[0].distance >= DIRECT_LIMITS.maxDistance)
    assert.ok(enabled.matches[0].relativeDistance < DIRECT_LIMITS.maxDistance)
    assert.ok(Math.abs(enabled.matches[0].centerX - 180.5) < 2)
    assert.deepEqual(matchSporePixels(cv, rgba, reference, rect, 1, undefined, { ...options, tuning: { ...options.tuning, relativeContrast: false, recoverIncompleteRims: false } }), baseline)
  } finally {
    rgba.delete()
  }
})

test('incomplete-rim recovery retains the measured contour rather than replacing it with a hull', () => {
  const { rgba, rect, reference } = matchingFixture()
  try {
    for (let row = 0; row < rgba.rows; row += 1) {
      for (let column = 120; column < rgba.cols; column += 1) {
        const horizontal = (column - 180) / 24
        const vertical = (row - 70) / 12
        const radius = Math.hypot(horizontal, vertical)
        const angle = Math.atan2(vertical, horizontal)
        const rim = radius >= 0.88 && radius <= 1.04 && Math.abs(angle) > Math.PI / 6
        const offset = (row * rgba.cols + column) * 4
        rgba.data.fill(rim ? 40 : 220, offset, offset + 3)
      }
    }
    const options = { mask: 'edges', tuning: { smoothing: 2, sensitivity: 5, sizeTolerance: 30 } }
    const trace = []
    matchSporePixels(cv, rgba, reference, rect, 1, event => trace.push(event), options)
    const candidate = trace.filter(event => event.stage === 'generated' && Math.abs(event.box.centerX - 180) < 20).sort((first, second) => second.box.width - first.box.width)[0]
    assert.ok(candidate)
    const compatibleReference = { ...reference, histogram: histogramForBox(rgba, candidate.box) }
    const baseline = matchSporePixels(cv, rgba, compatibleReference, rect, 1, undefined, options)
    const enabled = matchSporePixels(cv, rgba, compatibleReference, rect, 1, undefined, { ...options, tuning: { ...options.tuning, recoverIncompleteRims: true } })
    assert.equal(baseline.matches.length, 0)
    assert.equal(enabled.matches.length, 1, JSON.stringify(enabled))
    const recovered = enabled.matches[0]
    assert.equal(recovered.recovery, 'rim')
    assert.ok(recovered.area < reference.area * 0.7)
    assert.ok(recovered.outline.length > 8)
    assert.ok(recovered.outline.every(point => point.x > 145 && point.x < 215 && point.y > 45 && point.y < 95))
    const adaptive = matchSporePixels(cv, rgba, compatibleReference, rect, 1, undefined, {
      ...options, mask: 'adaptive', tuning: { ...options.tuning, recoverIncompleteRims: true },
    })
    assert.equal(adaptive.matches.length, 1, JSON.stringify(adaptive))
    const smallerGoldenBox = { ...rect, width: rect.width / 3, height: rect.height / 3 }
    const rejected = []
    const oversizedRim = matchSporePixels(cv, rgba, compatibleReference, smallerGoldenBox, 1, event => rejected.push(event), {
      ...options, tuning: { ...options.tuning, recoverIncompleteRims: true },
    })
    assert.equal(oversizedRim.matches.length, 0)
    assert.ok(rejected.some(event => event.reason === 'referenceDimensions'))
  } finally {
    rgba.delete()
  }
})

test('shape recovery finds disconnected edges even when no candidate contours are produced', () => {
  const { rgba, rect, reference } = matchingFixture()
  const edgeCv = new Proxy(cv, {
    get(target, name) {
      if (name === 'findContours') return () => {}
      if (name === 'Canny') return (input, output) => {
        input.copyTo(output)
        output.data.fill(0)
        for (const centerX of [60, 180]) {
          for (let sector = 0; sector < 4; sector += 1) {
            for (let sample = 0; sample < 100; sample += 1) {
              const angle = sector * Math.PI / 2 + 0.15 + sample / 99 * (Math.PI / 2 - 0.35)
              const x = Math.round(centerX + 24 * Math.cos(angle))
              const y = Math.round(70 + 12 * Math.sin(angle))
              output.data[y * output.cols + x] = 255
            }
          }
        }
      }
      return target[name]
    },
  })
  const options = { mask: 'edges', tuning: { smoothing: 2, sensitivity: 5, sizeTolerance: 30, completeFromShape: true } }
  try {
    const disabled = matchSporePixels(edgeCv, rgba, reference, rect, 1, undefined, {
      ...options, tuning: { ...options.tuning, completeFromShape: false },
    })
    assert.equal(disabled.matches.length, 0)
    const enabled = matchSporePixels(edgeCv, rgba, reference, rect, 1, undefined, options)
    assert.equal(enabled.matches.length, 1, JSON.stringify(enabled))
    assert.equal(enabled.matches[0].recovery, 'shape')
    assert.ok(Math.abs(enabled.matches[0].centerX - 180.5) < 3)
    assert.ok(Math.abs(enabled.matches[0].width - 48) < 4)
    assert.ok(Math.abs(enabled.matches[0].height - 24) < 4)
    const known = matchSporePixels(edgeCv, rgba, reference, rect, 1, undefined, {
      ...options, referenceBoxes: [{ ...rect, centerX: 180.5 }],
    })
    assert.equal(known.matches.length, 0)
  } finally {
    rgba.delete()
  }
})

test('shape edge search does not duplicate normally accepted spores', () => {
  const { rgba, rect, reference } = matchingFixture()
  try {
    const options = { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning: { ...module.exports.DEFAULT_MATCHING_SETTINGS, completeFromShape: false } }
    const baseline = matchSporePixels(cv, rgba, reference, rect, 1, undefined, options)
    assert.equal(baseline.matches.length, 1)
    const result = matchSporePixels(cv, rgba, reference, rect, 1, undefined, {
      ...options, tuning: { ...options.tuning, completeFromShape: true },
    })
    assert.equal(result.matches.length, 1)
    assert.deepEqual(result.matches, baseline.matches)
  } finally {
    rgba.delete()
  }
})

test('reviewed rejections stay excluded across settings changes and clearing restores detection', () => {
  const { rgba, rect, reference } = matchingFixture()
  const rejections = [{ box: { ...rect, centerX: 180.5 }, features: reference }]
  try {
    for (const multiPipeline of [false, true]) {
      const tuning = { ...module.exports.DEFAULT_MATCHING_SETTINGS, multiPipeline }
      const options = { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning, rejections }
      const trace = []
      const rejected = matchSporePixels(cv, rgba, reference, rect, 1, event => trace.push(event), options)
      assert.equal(rejected.matches.length, 0)
      assert.ok(trace.some(event => event.reason === 'reviewedRejection'))
      const cleared = matchSporePixels(cv, rgba, reference, rect, 1, undefined, { ...options, rejections: [] })
      assert.ok(cleared.matches.some(match => Math.abs(match.centerX - 180.5) < 3))
    }
    const scaled = new cv.Mat()
    try {
      cv.resize(rgba, scaled, new cv.Size(120, 70), 0, 0, cv.INTER_AREA)
      const result = matchSporePixels(cv, scaled, reference, rect, 0.5, undefined, {
        ...DEFAULT_CANDIDATE_PREPROCESSING, tuning: module.exports.DEFAULT_MATCHING_SETTINGS, rejections,
      })
      assert.equal(result.matches.length, 0)
    } finally {
      scaled.delete()
    }
    assert.equal(module.exports.overlapsReviewedRejection(cv, { ...rect, centerX: 180.5, angle: 175, width: 50 }, rejections), true)
    assert.equal(module.exports.overlapsReviewedRejection(cv, { ...rect, centerX: 240.5 }, rejections), false)
  } finally {
    rgba.delete()
  }
})

test('negative profiles flag closer rejected appearances, not ties or unrelated examples', () => {
  const positiveHistogram = new Array(256).fill(0)
  positiveHistogram[40] = 1
  const candidateHistogram = new Array(256).fill(0)
  candidateHistogram[40] = 0.9
  candidateHistogram[90] = 0.1
  const positive = { width: 48, height: 24, histogram: positiveHistogram, area: 800, q: 2, outline: [], polarity: 'dark' }
  const candidate = { ...positive, histogram: candidateHistogram }
  const unrelated = { ...positive, histogram: positiveHistogram.map((_, bin) => bin === 220 ? 1 : 0) }
  const score = module.exports.rejectionProfileSimilarity(cv, candidate, positive, [unrelated, candidate])
  assert.ok(score)
  assert.equal(score.negativeDistance, 0)
  assert.ok(score.positiveDistance >= 0.06)
  assert.equal(module.exports.rejectionProfileSimilarity(cv, candidate, candidate, [candidate]), undefined)
  assert.equal(module.exports.rejectionProfileSimilarity(cv, candidate, positive, [unrelated]), undefined)
  assert.equal(module.exports.rejectionProfileSimilarity(cv, candidate, positive, []), undefined)
})

test('negative-profile warnings retain matched candidates rather than rejecting them', () => {
  const { rgba, rect, reference } = matchingFixture()
  try {
    const tuning = { ...module.exports.DEFAULT_MATCHING_SETTINGS }
    const options = { ...DEFAULT_CANDIDATE_PREPROCESSING, tuning }
    const initial = matchSporePixels(cv, rgba, reference, rect, 1, undefined, options)
    assert.equal(initial.matches.length, 1)
    const candidate = initial.matches[0]
    const histogram = histogramForBox(rgba, candidate)
    const positiveHistogram = histogram.map(value => value * 0.85)
    positiveHistogram[150] += 0.15
    const positive = { ...reference, histogram: positiveHistogram, width: candidate.width, height: candidate.height }
    const negatives = [{ box: { ...rect, centerX: -200 }, features: { ...positive, histogram } }]
    const baseline = matchSporePixels(cv, rgba, positive, rect, 1, undefined, options)
    const flagged = matchSporePixels(cv, rgba, positive, rect, 1, undefined, { ...options, rejections: negatives })
    assert.equal(flagged.matches.length, baseline.matches.length)
    assert.ok(flagged.matches.length > 0)
    assert.ok(flagged.matches.some(match => match.rejectionSimilarity), JSON.stringify(flagged.matches))
  } finally {
    rgba.delete()
  }
})

test('detected boxes become editable measurement records and calibrated CSV rows', () => {
  const csvModule = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(
    readFileSync(new URL('../src/measurementCsv.ts', import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    },
  ).outputText)(() => geometryModule.exports, csvModule, csvModule.exports)
  const { detectionsToMeasurements, rawMeasurementsCsv, imageRecordCsv, parseImageRecordCsv, validateImageMeasurementData } = csvModule.exports
  const detections = [{ id: 'match-1', centerX: 60, centerY: 40, width: 20, height: 40, angle: 30, recovery: 'rim', outline: [{ x: 1, y: 1 }] }]
  const existing = [{ id: 1000, kind: 'box', objectId: 'manual', rect: { centerX: 15, centerY: 15, width: 10, height: 5, angle: 0 }, name: 'B3' }]
  const unchanged = structuredClone(existing)
  const records = detectionsToMeasurements(detections, existing, 1000)
  assert.equal(records[0].id, 1001)
  assert.equal(records[0].name, 'B4')
  assert.match(records[0].objectId, /^auto-/)
  assert.deepEqual(records[0].rect, { centerX: 60, centerY: 40, width: 40, height: 20, angle: -60 })
  assert.deepEqual(existing, unchanged)
  assert.equal(detections[0].width, 20)
  const calibration = { pixelsPerUnit: 10, unit: 'µm' }
  validateImageMeasurementData({ imageName: 'spores.png', imageWidth: 120, imageHeight: 100, calibration, measurements: [...existing, ...records] })
  const csv = rawMeasurementsCsv(records, calibration)
  assert.ok(csv.includes('"B4","Box","4","2","2.0000","µm","40","20","-60"'))
  const imported = parseImageRecordCsv(imageRecordCsv(records, calibration, 'spores.png', { x: 120, y: 100 }))
  assert.equal(imported.imageName, 'spores.png')
  assert.deepEqual(imported.calibration, calibration)
  assert.deepEqual(imported.measurements[0].rect, records[0].rect)
  const next = detectionsToMeasurements(detections, [...existing, ...records], 1000)
  assert.equal(next[0].id, 1002)
  assert.equal(next[0].name, 'B5')
  assert.throws(() => detectionsToMeasurements(Array(10001).fill(detections[0])), /Measurement limit/)
})

test('recording duplicate checks use rotated-box overlap', () => {
  const { boxIntersectionOverUnion } = module.exports
  const box = { centerX: 50, centerY: 50, width: 40, height: 10, angle: 40 }
  assert.ok(boxIntersectionOverUnion(cv, box, box) > 0.99)
  assert.ok(boxIntersectionOverUnion(cv, box, { ...box, centerX: 51 }) > 0.5)
  assert.ok(boxIntersectionOverUnion(cv, box, { ...box, angle: -40 }) < 0.5)
  assert.equal(boxIntersectionOverUnion(cv, box, { ...box, centerX: 200 }), 0)
})
