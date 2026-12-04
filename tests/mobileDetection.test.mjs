import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/mobileDetection.ts', import.meta.url), 'utf8')
const module = { exports: {} }
new Function('module', 'exports', ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(module, module.exports)
const { currentMobileDetectionStage, nextMobileDetectionStage } = module.exports

test('mobile search advances only after a detector finds no new candidates', () => {
  assert.equal(nextMobileDetectionStage('default', true), 'default')
  assert.equal(nextMobileDetectionStage('default', false), 'multi')
  assert.equal(nextMobileDetectionStage('multi', true), 'multi')
  assert.equal(nextMobileDetectionStage('multi', false), 'exhausted')
})

test('mobile search resets when its reviewed inputs or detection context change', () => {
  const inputs = {
    imageUrl: 'image', imageId: 'id', measurements: [{}], rejections: [],
    settings: {}, setSnapshots: [],
  }
  for (const stage of ['multi', 'exhausted']) {
    const progress = { ...inputs, stage }
    assert.equal(currentMobileDetectionStage(progress, inputs), stage)
    for (const key of ['measurements', 'rejections', 'settings', 'setSnapshots']) {
      const changed = { ...inputs, [key]: key === 'settings' ? {} : [...inputs[key]] }
      assert.equal(currentMobileDetectionStage(progress, changed), 'default', key)
    }
    assert.equal(currentMobileDetectionStage(progress, { ...inputs, imageUrl: 'other' }), 'default')
    assert.equal(currentMobileDetectionStage(progress, { ...inputs, imageId: 'other' }), 'default')
  }
  assert.equal(currentMobileDetectionStage(null, inputs), 'default')
})
