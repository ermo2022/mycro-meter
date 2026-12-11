import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/calibrationPreferences.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const storage = new Map()
const localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}
const module = { exports: {} }
new Function('require', 'module', 'exports', 'window', outputText)(
  () => ({ units: ['µm', 'mm', 'nm'] }),
  module,
  module.exports,
  { localStorage },
)
const { readAutoCalibrationPreset, saveAutoCalibrationPreset } = module.exports

test('auto calibration preference persists and restores the named scale', () => {
  const preset = { id: 'camera-400x', name: 'Camera 400x', calibration: { pixelsPerUnit: 8.5, unit: 'µm' } }
  saveAutoCalibrationPreset(preset)
  assert.deepEqual(readAutoCalibrationPreset(), preset)
  saveAutoCalibrationPreset(null)
  assert.equal(readAutoCalibrationPreset(), null)
})

test('invalid auto calibration preferences are ignored', () => {
  for (const value of [
    '{',
    JSON.stringify({ id: 'camera', name: 'Camera', calibration: { pixelsPerUnit: 0, unit: 'µm' } }),
    JSON.stringify({ id: 'camera', name: 'Camera', calibration: { pixelsPerUnit: 5, unit: 'inch' } }),
  ]) {
    storage.set('mycrometer-auto-calibration', value)
    assert.equal(readAutoCalibrationPreset(), null)
  }
})
