import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

function sourceModule(name, requireModule = () => ({})) {
  const module = { exports: {} }
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')
  new Function('require', 'module', 'exports', ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(requireModule, module, module.exports)
  return module.exports
}

const geometry = sourceModule('boxGeometry')
const { sortMeasurementsByMean } = sourceModule('measurementCsv', (name) => {
  if (name === './boxGeometry') return geometry
  throw new Error(`Unexpected dependency: ${name}`)
})

const box = (id, length, width) => ({
  id, kind: 'box', objectId: `object-${id}`, name: id,
  rect: { centerX: id, centerY: 0, width: length, height: width, angle: 0 },
})
const distance = (id, pixels) => ({
  id, kind: 'distance', name: id, start: { x: 0, y: 0 }, end: { x: pixels, y: 0 }, pixels,
})

test('measurement list sorts boxes by distance from selected mean and keeps distances last', () => {
  const measurements = [
    box(1, 5, 2),
    distance(4, 20),
    box(2, 10, 8),
    box(3, 15, 2),
    distance(5, 30),
  ]

  assert.deepEqual(
    sortMeasurementsByMean(measurements, 'length', true).map(({ id }) => id),
    [2, 1, 3, 4, 5],
  )
  assert.deepEqual(
    sortMeasurementsByMean(measurements, 'length', false).map(({ id }) => id),
    [1, 3, 2, 4, 5],
  )
  assert.deepEqual(
    sortMeasurementsByMean(measurements, 'width', true).map(({ id }) => id),
    [1, 3, 2, 4, 5],
  )
  assert.deepEqual(
    sortMeasurementsByMean(measurements, 'q', true).map(({ id }) => id),
    [1, 2, 3, 4, 5],
  )
})
