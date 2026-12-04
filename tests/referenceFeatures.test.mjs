import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { PNG } from 'pngjs'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const cv = await require('../vendor/opencv.js')
let imageSource
let imageRect
const browserCv = new Proxy(cv, {
  get(target, name) {
    if (name === 'imread') return canvas => extractPatch(cv, imageSource, { ...imageRect, width: canvas.width, height: canvas.height })
    return target[name]
  },
})
const source = readFileSync(new URL('../src/referenceFeatures.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const module = { exports: {} }
new Function('require', 'module', 'exports', outputText)(() => ({ loadOpenCv: async () => browserCv }), module, module.exports)
const { analyzeReferencePatch, analyzeReferenceContext, extractPatch, extractReferenceFeatures, learnReferenceFeatures } = module.exports

function ringPatch(size, outerRadius, innerRadius, spore, hole, background) {
  const data = new Uint8Array(size * size)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const radius = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2)
      data[y * size + x] = radius <= innerRadius ? hole : radius <= outerRadius ? spore : background
    }
  }
  return cv.matFromArray(size, size, cv.CV_8UC1, data)
}

test('reference area fills refraction holes in a dark spore', () => {
  const patch = ringPatch(60, 20, 10, 40, 230, 220)
  try {
    const result = analyzeReferencePatch(cv, patch)
    assert.ok(Math.abs(result.area - Math.PI * 20 ** 2) < Math.PI * 20 ** 2 * 0.08, `area ${result.area}`)
    assert.ok(result.outline.length > 4)
    assert.ok(Math.abs(result.histogram.reduce((total, value) => total + value, 0) - 1) < 1e-6)
    assert.equal(result.polarity, 'dark')
  } finally {
    patch.delete()
  }
})

test('reference area detects a bright spore on a dark background', () => {
  const patch = ringPatch(60, 18, 0, 220, 220, 30)
  try {
    const result = analyzeReferencePatch(cv, patch)
    assert.ok(Math.abs(result.area - Math.PI * 18 ** 2) < Math.PI * 18 ** 2 * 0.08, `area ${result.area}`)
    assert.equal(result.polarity, 'bright')
  } finally {
    patch.delete()
  }
})

test('extractPatch samples an axis-aligned box without shifting pixels', () => {
  const data = new Uint8Array(20 * 20).map((_, index) => index % 251)
  const gray = cv.matFromArray(20, 20, cv.CV_8UC1, data)
  const patch = extractPatch(cv, gray, { centerX: 10, centerY: 8, width: 6, height: 4, angle: 0 })
  try {
    assert.equal(patch.cols, 6)
    assert.equal(patch.rows, 4)
    assert.equal(patch.ucharAt(0, 0), data[6 * 20 + 7])
    assert.equal(patch.ucharAt(3, 5), data[9 * 20 + 12])
  } finally {
    gray.delete()
    patch.delete()
  }
})

test('body smoothing changes the outline without changing the appearance histogram', () => {
  const patch = ringPatch(60, 20, 10, 40, 230, 220)
  try {
    const sharp = analyzeReferencePatch(cv, patch, 0)
    const smooth = analyzeReferencePatch(cv, patch, 3)
    assert.deepEqual(smooth.histogram, sharp.histogram)
    assert.notDeepEqual(smooth.outline, sharp.outline)
    assert.ok(smooth.area > 0)
    assert.equal(smooth.polarity, sharp.polarity)
  } finally {
    patch.delete()
  }
})

test('reference context recovers a rim outside the tight box without expanding its histogram', () => {
  const context = ringPatch(80, 25, 19, 40, 220, 220)
  const width = 48
  const padding = 16
  const tight = context.roi(new cv.Rect(padding, padding, width, width))
  try {
    const original = analyzeReferencePatch(cv, tight, 0.5)
    const recovered = analyzeReferenceContext(cv, context, width, width, padding, 0.5)
    assert.deepEqual(recovered.histogram, original.histogram)
    assert.ok(recovered.area > Math.PI * 25 ** 2 * 0.85, `area ${recovered.area}`)
    assert.ok(recovered.outline.some(point => point.x < padding || point.x >= padding + width))
    assert.ok(recovered.outline.every(point => point.x > 0 && point.y > 0 && point.x < 79 && point.y < 79))
  } finally {
    tight.delete()
    context.delete()
  }
})

test('padded reference ignores background contours touching the search boundary', () => {
  const context = ringPatch(80, 25, 19, 40, 220, 220)
  try {
    for (let row = 0; row < 12; row += 1) {
      for (let column = 0; column < 12; column += 1) context.ucharPtr(row, column)[0] = 40
    }
    const result = analyzeReferenceContext(cv, context, 48, 48, 16, 0.5)
    assert.ok(result.area > 1600 && result.area < 2300, `area ${result.area}`)
    assert.ok(result.outline.every(point => point.x >= 14 && point.y >= 14 && point.x <= 66 && point.y <= 66))
  } finally {
    context.delete()
  }
})

test('reference context rejects a small interior feature when no outer boundary is visible', () => {
  const context = ringPatch(80, 14, 0, 40, 40, 220)
  const tight = context.roi(new cv.Rect(16, 16, 48, 48))
  try {
    const histogram = analyzeReferencePatch(cv, tight, 0.5).histogram
    const result = analyzeReferenceContext(cv, context, 48, 48, 16, 0.5)
    assert.deepEqual(result.outline, [])
    assert.deepEqual(result.histogram, histogram)
  } finally {
    tight.delete()
    context.delete()
  }
})

test('reference context preserves a genuine asymmetric indentation', () => {
  const context = ringPatch(80, 23, 0, 40, 40, 220)
  for (let y = 0; y < 28; y += 1) {
    for (let x = 35; x <= 43; x += 1) context.ucharPtr(y, x)[0] = 220
  }
  try {
    const result = analyzeReferenceContext(cv, context, 48, 48, 16, 0.5)
    assert.ok(result.outline.some(point => point.x >= 35 && point.x <= 43 && point.y >= 27 && point.y <= 30))
    assert.ok(result.outline.some(point => point.y < 20))
  } finally {
    context.delete()
  }
})

test('reference context recovers a broken outer rim using locally supported edges', () => {
  const context = ringPatch(80, 24, 20, 40, 220, 220)
  for (let y = 0; y < 25; y += 1) {
    for (let x = 38; x <= 41; x += 1) context.ucharPtr(y, x)[0] = 220
  }
  const tight = context.roi(new cv.Rect(16, 16, 48, 48))
  try {
    const histogram = analyzeReferencePatch(cv, tight, 0.5).histogram
    const result = analyzeReferenceContext(cv, context, 48, 48, 16, 0.5)
    assert.ok(result.outline.length > 4)
    assert.ok(result.area > 1500 && result.area < 2100, `area ${result.area}`)
    assert.deepEqual(result.histogram, histogram)
    assert.ok(result.outline.every(point => point.x > 0 && point.y > 0 && point.x < 79 && point.y < 79))
  } finally {
    tight.delete()
    context.delete()
  }
})

test('reference context favors the outer boundary over interior detours for set 3 B15', () => {
  const directory = new URL('../regression-testsets/set3/items/item_001/', import.meta.url)
  const metadata = JSON.parse(readFileSync(new URL('metadata.json', directory), 'utf8'))
  const rect = metadata.measurements.find(item => item.name === 'B15').rect
  const image = PNG.sync.read(readFileSync(new URL('image.png', directory)))
  const rgba = cv.matFromArray(image.height, image.width, cv.CV_8UC4, image.data)
  const gray = new cv.Mat()
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
  const width = Math.round(rect.width)
  const height = Math.round(rect.height)
  const padding = Math.ceil(Math.max(4, Math.min(width, height) * 0.2))
  const context = extractPatch(cv, gray, { ...rect, width: width + 2 * padding, height: height + 2 * padding })
  try {
    const result = analyzeReferenceContext(cv, context, width, height, padding, rect.height * 0.02, 5)
    const perimeter = result.outline.reduce((length, point, index, outline) => {
      const next = outline[(index + 1) % outline.length]
      return length + Math.hypot(next.x - point.x, next.y - point.y)
    }, 0)
    assert.ok(result.outline.length >= 3)
    assert.ok(perimeter < 260, `perimeter ${perimeter}`)
    assert.ok(result.area > 1800, `area ${result.area}`)
  } finally {
    context.delete()
    gray.delete()
    rgba.delete()
  }
})

test('reference context does not invent an outline from a short arc', () => {
  const context = ringPatch(80, 24, 20, 40, 220, 220)
  for (let y = 0; y < 80; y += 1) {
    for (let x = 0; x < 80; x += 1) {
      if (y >= 30 || x < 28 || x > 51) context.ucharPtr(y, x)[0] = 220
    }
  }
  try {
    assert.deepEqual(analyzeReferenceContext(cv, context, 48, 48, 16, 0.5).outline, [])
  } finally {
    context.delete()
  }
})

test('reference context follows the outer boundary while retaining interior texture in appearance', () => {
  const plain = ringPatch(80, 23, 0, 110, 110, 220)
  const textured = new cv.Mat()
  plain.copyTo(textured)
  for (let y = 31; y < 49; y += 1) {
    for (let x = 31; x < 49; x += 1) {
      if ((x + y) % 4 === 0) textured.ucharPtr(y, x)[0] = 30
    }
  }
  try {
    const outer = analyzeReferenceContext(cv, plain, 48, 48, 16, 0.5)
    const noisy = analyzeReferenceContext(cv, textured, 48, 48, 16, 0.5)
    assert.ok(noisy.outline.length > 4)
    assert.ok(Math.abs(noisy.area - outer.area) < outer.area * 0.1)
    assert.ok(noisy.outline.every(point => Math.hypot(point.x - 39.5, point.y - 39.5) > 20))
    assert.notDeepEqual(noisy.histogram, outer.histogram)
  } finally {
    plain.delete()
    textured.delete()
  }
})

test('rotated padded reference preserves manual geometry and tight-box appearance in source pixels', async () => {
  const gray = ringPatch(120, 25, 19, 40, 220, 220)
  imageSource = new cv.Mat()
  cv.cvtColor(gray, imageSource, cv.COLOR_GRAY2RGBA)
  imageRect = { centerX: 60, centerY: 60, width: 48, height: 48, angle: 37 }
  const tightRgba = extractPatch(cv, imageSource, imageRect)
  const tightGray = new cv.Mat()
  const originalDocument = globalThis.document
  globalThis.document = { createElement: () => ({ getContext: () => ({ translate() {}, rotate() {}, drawImage() {} }) }) }
  try {
    cv.cvtColor(tightRgba, tightGray, cv.COLOR_RGBA2GRAY)
    const original = analyzeReferencePatch(cv, tightGray, 0.5)
    const result = await extractReferenceFeatures({ naturalWidth: 120, naturalHeight: 120 }, imageRect, 0.5 / 48 * 100)
    assert.equal(result.width, imageRect.width)
    assert.equal(result.height, imageRect.height)
    assert.equal(result.q, 1)
    assert.deepEqual(result.histogram, original.histogram)
    assert.equal(result.polarity, original.polarity)
    assert.ok(result.area > 1600, `area ${result.area}`)
    assert.ok(result.outline.every(point => Math.hypot(point.x - 60, point.y - 60) > 23 && Math.hypot(point.x - 60, point.y - 60) < 27))
    assert.deepEqual(imageRect, { centerX: 60, centerY: 60, width: 48, height: 48, angle: 37 })
  } finally {
    gray.delete()
    imageSource.delete()
    imageSource = undefined
    tightRgba.delete()
    tightGray.delete()
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})

test('learned reference uses robust median geometry and a majority-polarity appearance model', () => {
  const histogram = (darkBin) => Array.from({ length: 256 }, (_, bin) => bin === darkBin ? 1 : 0)
  const samples = [
    { width: 20, height: 10, q: 2, area: 120, histogram: histogram(20), outline: [{ x: 1, y: 1 }], polarity: 'dark' },
    { width: 22, height: 11, q: 2, area: 130, histogram: histogram(30), outline: [{ x: 2, y: 2 }], polarity: 'dark' },
    { width: 24, height: 12, q: 2, area: 140, histogram: histogram(40), outline: [{ x: 3, y: 3 }], polarity: 'dark' },
    { width: 80, height: 40, q: 2, area: 500, histogram: histogram(220), outline: [{ x: 4, y: 4 }], polarity: 'bright' },
  ]

  const learned = learnReferenceFeatures(samples)
  assert.equal(learned.width, 23)
  assert.equal(learned.height, 11.5)
  assert.equal(learned.q, 2)
  assert.equal(learned.area, 135)
  assert.equal(learned.polarity, 'dark')
  assert.equal(learned.histogram[20], 1 / 3)
  assert.equal(learned.histogram[30], 1 / 3)
  assert.equal(learned.histogram[40], 1 / 3)
  assert.equal(learned.histogram[220], 0)
  assert.equal(learned.sampleOutlines.length, samples.length)
})

test('a single reviewed spore provides its own reference geometry and appearance', () => {
  const histogram = Array.from({ length: 256 }, (_, bin) => bin === 40 ? 1 : 0)
  const sample = { width: 20, height: 10, q: 2, area: 120, histogram, outline: [{ x: 25, y: 30 }], polarity: 'dark' }
  assert.deepEqual(learnReferenceFeatures([sample]), { ...sample, sampleOutlines: [sample.outline] })
})

test('learned reference prefers an available outer outline over an unoutlined median sample', () => {
  const histogram = Array.from({ length: 256 }, (_, bin) => bin === 40 ? 1 : 0)
  const sample = { width: 20, height: 10, q: 2, area: 120, histogram, outline: [], polarity: 'dark' }
  const outline = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 10, y: 10 }]
  const learned = learnReferenceFeatures([sample, { ...sample, width: 21, outline }])
  assert.deepEqual(learned.outline, outline)
  assert.deepEqual(learned.sampleOutlines, [[], outline])
})
