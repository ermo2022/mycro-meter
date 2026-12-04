import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const source = ts.createSourceFile('App.tsx', readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const names = ['toImagePoint', 'onPointerDown', 'placeCalibrationPoint', 'onPointerMove', 'finishCanvasPointer']
const declarations = new Map()
function visit(node) {
  if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(source))) {
    declarations.set(node.name.getText(source), node.initializer.getText(source))
  }
  ts.forEachChild(node, visit)
}
visit(source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'App'))
for (const name of names) assert.ok(declarations.has(name), name)
const { outputText } = ts.transpileModule(
  [...declarations].map(([name, value]) => `const ${name} = ${value}`).join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
)

function workspace(zoom = 1) {
  const state = {
    calibrationDraft: null, calibrationLocked: false, calibrationEntering: false,
    knownLength: '', status: '', dragOrigin: null, manualStart: null, manualDraft: null,
    detectionNotice: null, zoom, pan: { x: 0, y: 0 },
  }
  const dependencies = {
    calibration: null, tool: 'calibrate', detecting: false,
    imageSize: { x: 1000, y: 1000 },
    canvasRef: { current: {} },
    viewRef: { current: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1064, height: 1064 }) } },
    distance: (a, b) => Math.hypot(b.x - a.x, b.y - a.y),
    clampZoom: value => Math.min(20, Math.max(0.25, value)),
    touchPointersRef: { current: new Map() },
    ...Object.fromEntries(['pinchRef', 'measurementGestureRef', 'calibrationHandleRef', 'calibrationTapRef'].map(key => [key, { current: null }])),
    ...Object.fromEntries(Object.keys(state).map(key => [
      `set${key[0].toUpperCase()}${key.slice(1)}`, value => { state[key] = value },
    ])),
  }
  const factory = new Function(...Object.keys(dependencies), ...Object.keys(state), `${outputText}; return { ${names.join(', ')} }`)
  const event = (point, pointerType, pointerId) => ({
    clientX: 532 + (point.x - 500) * state.zoom + state.pan.x,
    clientY: 532 + (point.y - 500) * state.zoom + state.pan.y,
    pointerType, pointerId, button: 0,
    currentTarget: { setPointerCapture() {} },
  })
  const dispatch = (name, point, pointerType = 'mouse', pointerId = 1) => {
    factory(...Object.values(dependencies), ...Object.values(state))[name](event(point, pointerType, pointerId))
  }
  return {
    state, dispatch,
    tap(point, pointerType = 'mouse') {
      dispatch('onPointerDown', point, pointerType)
      dispatch('finishCanvasPointer', point, pointerType)
    },
  }
}

for (const pointerType of ['mouse', 'touch']) {
  test(`${pointerType}: a nearby tap corrects the first point without placing the second`, () => {
    const app = workspace()
    app.tap({ x: 100, y: 100 }, pointerType)
    // The preview endpoint is not a placed point and must not intercept this tap.
    app.dispatch('onPointerMove', { x: 110, y: 100 }, pointerType)
    app.tap({ x: 110, y: 100 }, pointerType)
    assert.deepEqual(app.state.calibrationDraft, { start: { x: 110, y: 100 }, end: { x: 110, y: 100 } })
    assert.equal(app.state.calibrationLocked, false)
    app.tap({ x: 300, y: 100 }, pointerType)
    assert.equal(app.state.calibrationLocked, true)
    assert.deepEqual(app.state.calibrationDraft.end, { x: 300, y: 100 })
  })

  test(`${pointerType}: taps adjust either placed endpoint and preserve the entered distance`, () => {
    const app = workspace()
    app.tap({ x: 100, y: 100 }, pointerType)
    app.tap({ x: 300, y: 100 }, pointerType)
    app.state.knownLength = '10'
    app.state.calibrationEntering = true
    app.tap({ x: 112, y: 105 }, pointerType)
    app.tap({ x: 290, y: 102 }, pointerType)
    assert.deepEqual(app.state.calibrationDraft, { start: { x: 112, y: 105 }, end: { x: 290, y: 102 } })
    app.tap({ x: 500, y: 500 }, pointerType)
    assert.deepEqual(app.state.calibrationDraft, { start: { x: 112, y: 105 }, end: { x: 290, y: 102 } })
    assert.equal(app.state.knownLength, '10')
    assert.equal(app.state.calibrationEntering, true)
    assert.equal(app.state.calibrationLocked, true)
  })
}

test('the adjustment radius stays at 32 screen pixels across zoom levels', () => {
  for (const zoom of [0.5, 1, 4]) {
    const app = workspace(zoom)
    app.tap({ x: 100, y: 100 })
    const adjusted = { x: 100 + 32 / zoom, y: 100 }
    app.tap(adjusted)
    assert.deepEqual(app.state.calibrationDraft.start, adjusted)
    assert.equal(app.state.calibrationLocked, false)
    app.tap({ x: adjusted.x + 33 / zoom, y: 100 })
    assert.equal(app.state.calibrationLocked, true)
  }
})

test('overlapping adjustment regions choose the nearer endpoint, with ties choosing the first', () => {
  const app = workspace()
  app.tap({ x: 100, y: 100 })
  app.tap({ x: 140, y: 100 })
  app.tap({ x: 125, y: 100 })
  assert.deepEqual(app.state.calibrationDraft, { start: { x: 100, y: 100 }, end: { x: 125, y: 100 } })
  app.tap({ x: 112.5, y: 100 })
  assert.deepEqual(app.state.calibrationDraft, { start: { x: 112.5, y: 100 }, end: { x: 125, y: 100 } })
})

test('starting a pinch near the first point cancels its pending correction', () => {
  const app = workspace()
  app.tap({ x: 100, y: 100 }, 'touch')
  app.dispatch('onPointerDown', { x: 110, y: 100 }, 'touch', 1)
  app.dispatch('onPointerDown', { x: 300, y: 100 }, 'touch', 2)
  app.dispatch('finishCanvasPointer', { x: 110, y: 100 }, 'touch', 1)
  app.dispatch('finishCanvasPointer', { x: 300, y: 100 }, 'touch', 2)
  assert.deepEqual(app.state.calibrationDraft, { start: { x: 100, y: 100 }, end: { x: 100, y: 100 } })
  assert.equal(app.state.calibrationLocked, false)
})

test('placed endpoints still support dragging beyond their adjustment region', () => {
  for (const pointerType of ['mouse', 'touch']) {
    const app = workspace()
    app.tap({ x: 100, y: 100 }, pointerType)
    app.tap({ x: 300, y: 100 }, pointerType)
    app.dispatch('onPointerDown', { x: 105, y: 100 }, pointerType)
    app.dispatch('onPointerMove', { x: 200, y: 150 }, pointerType)
    app.dispatch('finishCanvasPointer', { x: 200, y: 150 }, pointerType)
    assert.deepEqual(app.state.calibrationDraft, { start: { x: 200, y: 150 }, end: { x: 300, y: 100 } })
  }
})
