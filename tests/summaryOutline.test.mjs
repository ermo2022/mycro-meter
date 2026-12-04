import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const modules = new Map()
function load(name) {
  if (name === './objectDetection') return {}
  if (modules.has(name)) return modules.get(name)
  const source = readFileSync(new URL(`../src/${name.slice(2)}.ts`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const module = { exports: {} }
  new Function('require', 'module', 'exports', outputText)(load, module, module.exports)
  modules.set(name, module.exports)
  return module.exports
}

const reference = load('./referenceFeatures')
const { buildAcceptedOutline, measurementOutlineKey } = load('./summaryOutline')
const image = {}
const box = (centerX, width = 20) => ({ centerX, centerY: 30, width, height: 10, angle: 0 })
const measurement = (id, rect) => ({ id, kind: 'box', name: `B${id}`, objectId: `${id}`, rect })
const outline = ({ centerX, centerY, width, height }) => [
  { x: centerX - width / 2, y: centerY - height / 2 },
  { x: centerX + width / 2, y: centerY - height / 2 },
  { x: centerX + width / 2, y: centerY + height / 2 },
  { x: centerX - width / 2, y: centerY + height / 2 },
]

test('accepted box changes update the profile and reuse unchanged extracted outlines', async () => {
  const calls = []
  reference.extractReferenceFeatures = async (_image, rect, smoothing, sensitivity) => {
    calls.push({ rect, smoothing, sensitivity })
    return { outline: outline(rect) }
  }
  const first = box(20, 20)
  const second = box(60, 30)
  const cache = new Map()
  const one = await buildAcceptedOutline(image, [first], 2, 5, cache, () => true)
  const two = await buildAcceptedOutline(image, [first, second], 2, 5, cache, () => true)
  assert.notDeepEqual(two, one)
  assert.equal(calls.length, 2)
  await buildAcceptedOutline(image, [first, { ...second, width: 35 }], 2, 5, cache, () => true)
  assert.equal(calls.length, 3)
  await buildAcceptedOutline(image, [first], 2, 5, cache, () => true)
  assert.equal(calls.length, 3)
  await buildAcceptedOutline(image, [first], 3, 5, cache, () => true)
  assert.equal(calls.length, 4)

  const key = measurementOutlineKey([measurement(1, first)])
  assert.equal(key, measurementOutlineKey([measurement(1, first), { kind: 'distance', id: 2 }]))
  assert.notEqual(key, measurementOutlineKey([measurement(1, first), measurement(2, second)]))
  assert.notEqual(key, measurementOutlineKey([measurement(1, { ...first, width: 25 })]))
  assert.equal(measurementOutlineKey([]), '[]')
})

test('profile samples at most 12 representative boxes', async () => {
  let calls = 0
  reference.extractReferenceFeatures = async (_image, rect) => {
    calls += 1
    return { outline: outline(rect) }
  }
  const points = await buildAcceptedOutline(image, Array.from({ length: 30 }, (_, index) => box(index * 30)), 2, 5, new Map(), () => true)
  assert.equal(calls, 12)
  assert.ok(points.length >= 3)
})

test('superseded analysis does not cache or return an old profile', async () => {
  let active = true
  let started
  let finish
  const startedPromise = new Promise((resolve) => { started = resolve })
  reference.extractReferenceFeatures = async (_image, rect) => {
    started()
    await new Promise((resolve) => { finish = resolve })
    return { outline: outline(rect) }
  }
  const cache = new Map()
  const result = buildAcceptedOutline(image, [box(20)], 2, 5, cache, () => active)
  await startedPromise
  active = false
  finish()
  assert.equal(await result, undefined)
  assert.equal(cache.size, 0)
})

test('missing outlines and extraction errors are reported separately', async () => {
  reference.extractReferenceFeatures = async () => ({ outline: [] })
  assert.equal(await buildAcceptedOutline(image, [box(20)], 2, 5, new Map(), () => true), null)
  reference.extractReferenceFeatures = async () => { throw new Error('OpenCV failed') }
  await assert.rejects(buildAcceptedOutline(image, [box(20)], 2, 5, new Map(), () => true), /OpenCV failed/)
})
