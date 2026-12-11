import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const source = ts.createSourceFile('App.tsx', readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const referenceSource = readFileSync(new URL('../src/referenceFeatures.ts', import.meta.url), 'utf8')
const referenceModule = { exports: {} }
const compiledReference = ts.transpileModule(referenceSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
new Function('require', 'module', 'exports', compiledReference)(() => ({}), referenceModule, referenceModule.exports)
const { LEARNED_REFERENCE_MINIMUM } = referenceModule.exports
const helper = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'formatBoxDimensionsText')
assert.ok(helper)
const definition = [
  'function formatLength(length) {',
  '  if (length >= 100) return length.toFixed(1)',
  '  if (length >= 10) return length.toFixed(2)',
  '  return length.toFixed(3)',
  '}',
  helper.getText(source).replace(/^export\s+/, ''),
].join('\n')

const { outputText } = ts.transpileModule(definition, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
})

function formatBoxDimensionsTextFactory() {
  const module = { exports: {} }
  const fn = new Function('module', `${outputText}; return formatBoxDimensionsText`)(module)
  return fn
}

test('box labels omit angle but keep width and height', () => {
  const formatBoxDimensionsText = formatBoxDimensionsTextFactory()
  assert.equal(formatBoxDimensionsText(120, 80, { pixelsPerUnit: 10, unit: 'mm' }), '12.00 × 8.000 mm')
  assert.equal(formatBoxDimensionsText(120, 80), '120 × 80 px')
})

test('box labels automatically report the longer dimension first', () => {
  const formatBoxDimensionsText = formatBoxDimensionsTextFactory()
  assert.equal(formatBoxDimensionsText(80, 120, { pixelsPerUnit: 10, unit: 'mm' }), '12.00 × 8.000 mm')
  assert.equal(formatBoxDimensionsText(80, 120), '120 × 80 px')
})

test('summary outline is scaled proportionally and belongs to the current image', () => {
  let initializer
  let currentOutline
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'summaryOutlinePoints') initializer = node.initializer
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'currentSummaryOutline') currentOutline = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(initializer && ts.isCallExpression(initializer) && currentOutline)
  const outlineModule = { exports: {} }
  const compiledOutline = ts.transpileModule(readFileSync(new URL('../src/outlineShape.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  new Function('require', 'module', 'exports', compiledOutline)(() => ({}), outlineModule, outlineModule.exports)
  const callback = initializer.arguments[0].getText(source)
  const { outputText } = ts.transpileModule(`const currentSummaryOutline = ${currentOutline.getText(source)}; const points = ${callback}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  const render = new Function('summaryOutline', 'imageUrl', 'imageId', 'outlineMeasurementKey', 'outlineThumbnailPoints', `${outputText}; return points()`)
  const renderOutline = (outline, url, id, key = 'boxes-a') => render(outline, url, id, key, outlineModule.exports.outlineThumbnailPoints)
  const outline = { imageUrl: 'image-a', imageId: 'a', measurementKey: 'boxes-a', points: [
    { x: -10, y: -5 }, { x: 10, y: -5 }, { x: 10, y: 5 }, { x: -10, y: 5 },
  ] }
  assert.equal(renderOutline(null, 'image-a', 'a'), undefined)
  assert.equal(renderOutline(outline, 'image-b', 'a'), undefined)
  assert.equal(renderOutline(outline, 'image-a', 'b'), undefined)
  assert.equal(renderOutline(outline, 'image-a', 'a', 'boxes-b'), undefined)
  const points = renderOutline(outline, 'image-a', 'a').split(' ').map(point => point.split(',').map(Number))
  assert.deepEqual(points[0], points.at(-1))
  assert.equal((points[1][0] - points[0][0]) / (points[2][1] - points[1][1]), 2)
  assert.ok(points.every(([x, y]) => x >= 0 && x <= 100 && y >= 0 && y <= 60))
})

test('exiting auto-detect discards session drafts without changing recorded measurements or tuning', () => {
  let reset
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'resetAutoDetect') reset = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(reset)
  const { outputText } = ts.transpileModule(`const reset = ${reset.getText(source)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })

  for (const phase of ['selecting', 'matching', 'results', 'reviewing', 'editing']) {
    const measurements = [{ id: 1, name: 'B1' }]
    const matchingSettings = { smoothing: 3, sensitivity: 6 }
    const reviewRejections = [{ box: { centerX: 20, centerY: 30 } }]
    const state = {
      boxEditor: phase === 'selecting' || phase === 'editing' ? {} : null,
      selectingReference: phase === 'selecting',
      sporeReference: {}, matchingBusy: phase === 'matching', mobileDetectionResultsOpen: true,
      detectionReview: [{}], detectionReviewError: 'Review error',
      editingReviewId: phase === 'editing' ? 'candidate-1' : null,
      recordingDetections: false, rejectingDetection: true, includeTentativeMeasurements: true, showRejectedOutlines: true,
      manualStart: {}, manualDraft: {}, detecting: phase === 'selecting',
      measurements, matchingSettings, reviewRejections,
    }
    const referenceTokenRef = { current: 4 }
    const detectionEpochRef = { current: 2 }
    let terminated = 0
    let cancelled = 0
    const matchingWorkerRef = { current: { terminate() { terminated += 1 } } }
    const matchingWorkerRejectRef = { current(error) {
      assert.equal(error.message, 'Detection cancelled')
      assert.equal(referenceTokenRef.current, 5, 'invalidate results before rejecting the job')
      cancelled += 1
    } }
    const dependencies = {
      referenceTokenRef, detectionEpochRef, matchingWorkerRef, matchingWorkerRejectRef,
      selectingReference: state.selectingReference, editingReviewId: state.editingReviewId,
      ...Object.fromEntries(Object.keys(state).map(key => [
        `set${key[0].toUpperCase()}${key.slice(1)}`, value => { state[key] = value },
      ])),
    }
    const reset = new Function(...Object.keys(dependencies), `${outputText}; return reset`)(...Object.values(dependencies))
    reset()
    assert.equal(referenceTokenRef.current, 5, phase)
    assert.equal(detectionEpochRef.current, 3, phase)
    assert.equal(terminated, 1, phase)
    assert.equal(cancelled, 1, phase)
    assert.equal(matchingWorkerRef.current, null, phase)
    assert.equal(matchingWorkerRejectRef.current, null, phase)
    assert.deepEqual(state, {
      boxEditor: null, selectingReference: false, sporeReference: null, matchingBusy: false, mobileDetectionResultsOpen: false,
      detectionReview: null, detectionReviewError: null, editingReviewId: null,
      recordingDetections: false, rejectingDetection: false, includeTentativeMeasurements: false, showRejectedOutlines: false,
      manualStart: null, manualDraft: null, detecting: false, measurements, matchingSettings, reviewRejections,
    }, phase)
    reset()
    assert.equal(terminated, 1, 'repeated exits do not terminate a different worker')
    assert.equal(cancelled, 1, 'repeated exits do not reject again')
    assert.equal(state.sporeReference, null, 'repeated exits remain safe')
  }
})

test('loading and unloading images clear the complete pending auto-detect session', async () => {
  const declarations = new Map()
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ['resetAutoDetect', 'resetReviewRejections', 'loadImage', 'unloadImage'].includes(node.name.getText(source))) {
      declarations.set(node.name.getText(source), node.initializer.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const definitions = [...declarations].map(([name, value]) => `const ${name} = ${value}`).join('\n')
  const { outputText } = ts.transpileModule(definitions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })

  for (const action of ['loadImage', 'unloadImage']) {
    let image
    const state = {
      sporeReference: {}, detectionReview: [{}], detectionReviewError: 'Review error',
      editingReviewId: 'candidate-1', boxEditor: {}, selectingReference: false,
      matchingBusy: true, recordingDetections: true,
      rejectingDetection: true, reviewRejections: [{ box: {} }],
      includeTentativeMeasurements: true, showRejectedOutlines: true,
    }
    const referenceTokenRef = { current: 4 }
    const dependencies = {
      Image: class { naturalWidth = 600; naturalHeight = 400; constructor() { image = this } },
      MAX_IMAGE_RECORD_IMAGE_PIXELS: 40_000_000,
      imageLoadEpochRef: { current: 0 }, referenceTokenRef, detectionEpochRef: { current: 0 },
      matchingWorkerRef: { current: null }, matchingWorkerRejectRef: { current: null },
      autoCalibrationPreset: action === 'loadImage'
        ? { id: 'camera', name: 'Camera', calibration: { pixelsPerUnit: 8, unit: 'µm' } }
        : null,
      applyDetectionAreaDefaults() {},
      imageRef: { current: {} }, measurementGestureRef: { current: {} },
      reviewRejectionsRef: { current: [...state.reviewRejections] },
      autoCircularCropAppliedRef: { current: true }, lastDetectionPointRef: { current: {} },
      selectingReference: false, editingReviewId: 'candidate-1',
      ...Object.fromEntries([...definitions.matchAll(/\b(set[A-Z]\w*)\(/g)].map(([, setter]) => [
        setter, value => { state[setter[3].toLowerCase() + setter.slice(4)] = value },
      ])),
    }
    const actions = new Function(...Object.keys(dependencies), `${outputText}; return { loadImage, unloadImage }`)(...Object.values(dependencies))
    if (action === 'loadImage') {
      actions.loadImage('blob:new-image', 'new.png', null, 'image-2', new Blob())
      await image.onload()
    } else {
      actions.unloadImage()
    }
    assert.equal(referenceTokenRef.current, 5, action)
    for (const key of ['sporeReference', 'detectionReview', 'detectionReviewError', 'editingReviewId', 'boxEditor']) {
      assert.equal(state[key], null, `${action}: ${key}`)
    }
    for (const key of ['selectingReference', 'matchingBusy', 'recordingDetections', 'rejectingDetection', 'includeTentativeMeasurements', 'showRejectedOutlines']) {
      assert.equal(state[key], false, `${action}: ${key}`)
    }
    assert.deepEqual(state.measurements, [], action)
    assert.deepEqual(state.reviewRejections, [], `${action}: rejection profile cleared`)
    assert.deepEqual(dependencies.reviewRejectionsRef.current, [], `${action}: worker rejection memory cleared`)
    if (action === 'loadImage') {
      assert.deepEqual(state.calibration, dependencies.autoCalibrationPreset.calibration)
      assert.equal(state.selectedCalibrationPresetId, dependencies.autoCalibrationPreset.id)
      assert.equal(state.tool, 'measure')
      assert.equal(state.status, 'Calibration applied · Camera')
    }
  }
})

test('analysis sections appear only when their prerequisite data is available', () => {
  const conditions = new Map()
  function visit(node) {
    if (ts.isJsxElement(node) && ts.isBinaryExpression(node.parent)) {
      const attributes = node.openingElement.attributes.properties
      const className = attributes.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'className')?.initializer?.text
      const label = attributes.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'aria-labelledby')?.initializer?.text
      conditions.set(label ?? className, node.parent.left.getText(source))
      const onClick = attributes.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'onClick')?.initializer?.expression?.getText(source)
      if (onClick === 'exportActiveImageRecord') conditions.set('current-image-record-export', node.parent.left.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const visible = (key, state) => {
    assert.ok(conditions.has(key), key)
    return new Function('imageSize', 'calibration', 'measurements', 'boxMeasurements', 'setSnapshots', 'imageBlob', `return Boolean(${conditions.get(key)})`)(
      state.image ? { x: 100, y: 80 } : null, state.calibrated ? {} : null,
      Array(state.measurements ?? 0), Array(state.boxes ?? 0), Array(state.setImages ?? 0), state.image ? {} : null,
    )
  }
  for (const [state, expected] of [
    [{}, [false, false, false, false, false, false, false, false]],
    [{ image: true }, [true, false, false, false, false, true, false, false]],
    [{ image: true, calibrated: true }, [true, true, true, false, false, true, true, false]],
    [{ image: true, calibrated: true, measurements: 1, boxes: 1 }, [true, true, true, true, true, true, true, false]],
    [{ image: true, measurements: 1, boxes: 1 }, [true, false, true, false, false, true, false, false]],
    [{ setImages: 2 }, [false, false, false, false, true, true, true, false]],
    [{ image: true, setImages: 2 }, [true, false, false, false, true, true, true, false]],
    [{ image: true, calibrated: true, setImages: 2 }, [true, true, true, false, true, true, true, true]],
  ]) {
    assert.deepEqual(['scale-section', 'detection-settings-title', 'results-section', 'overview-title', 'measurement-set-title', 'panel-bottom', 'project-export-actions', 'current-image-record-export'].map(key => visible(key, state)), expected)
  }
})

test('calibration presets keep save visible and use selected or new preset IDs', () => {
  const appText = source.getFullText()
  assert.ok(appText.includes('className="calibration-preset-name-row"'))
  assert.ok(appText.includes('persistCalibrationPreset(selectedCalibrationPresetId || crypto.randomUUID(), calibrationPresetName)'))
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.ok(css.includes('.calibration-preset-name-row {'))
  assert.ok(!css.includes('grid-template-columns: minmax(180px, 2fr)'))
})

test('renaming the active default preset refreshes its persisted notice name', async () => {
  let initializer
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'persistCalibrationPreset') initializer = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(initializer)
  const { outputText } = ts.transpileModule(`const persistCalibrationPreset = ${initializer.getText(source)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })

  const original = { id: 'camera', name: 'Old name', calibration: { pixelsPerUnit: 8, unit: 'µm' }, updatedAt: 1 }
  let presets = [original]
  let autoPreset = { id: original.id, name: original.name, calibration: original.calibration }
  let persistedAutoPreset = null
  const dependencies = {
    savedCalibrationPresets: presets,
    calibration: original.calibration,
    calibrationPresetBusy: false,
    autoCalibrationPreset: autoPreset,
    saveCalibrationPreset: async preset => preset,
    deleteCalibrationPreset: async () => {},
    setCalibrationPresetBusy() {},
    setCalibrationPresetError() {},
    setSavedCalibrationPresets: update => { presets = update(presets) },
    setSelectedCalibrationPresetId() {},
    setCalibrationPresetName() {},
    setAutoCalibrationPreset: preset => { autoPreset = preset },
    saveAutoCalibrationPreset: preset => { persistedAutoPreset = preset },
    setAutoCalibrationActive() {},
    setStatus() {},
    async listCalibrationPresets() { return presets },
  }
  const rename = new Function(...Object.keys(dependencies), `${outputText}; return persistCalibrationPreset`)(...Object.values(dependencies))
  await rename(original.id, 'New name', true)

  assert.equal(presets[0].name, 'New name')
  assert.equal(autoPreset.name, 'New name')
  assert.equal(persistedAutoPreset.name, 'New name')
})

test('scale controls are managed by the panel and collapse after calibration or preset selection', () => {
  const functions = new Map()
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ['saveCalibration', 'applyCalibrationPreset'].includes(node.name.text)) {
      functions.set(node.name.text, node.initializer.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.match(source.getText(source), /data-desktop-panel=\{desktopPanel \?\? ''\}/)
  assert.match(source.getText(source), /aria-controls="image-scale-section"/)

  const noop = () => {}
  let collapsed = 0
  let applied
  const dependencies = {
    calibrationDraft: { start: { x: 0, y: 0 }, end: { x: 100, y: 0 } },
    knownLength: '10', calibrationUnit: 'µm', imageSize: { x: 100 },
    savedCalibrationPresets: [{ id: 'camera', name: 'Camera', calibration: { pixelsPerUnit: 8, unit: 'mm' } }],
    autoCalibrationPreset: null, setAutoCalibrationActive: noop,
    distance: (start, end) => Math.hypot(end.x - start.x, end.y - start.y),
    setCalibration: value => { applied = value },
    collapseScale: () => { collapsed++ },
    setSelectedCalibrationPresetId: noop, setCalibrationPresetName: noop, applyDetectionAreaDefaults: noop,
    setCalibrationDraft: noop, setCalibrationLocked: noop, setTool: noop, setStatus: noop,
  }
  const action = name => {
    assert.ok(functions.has(name))
    const { outputText } = ts.transpileModule(`const action = ${functions.get(name)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
    return new Function(...Object.keys(dependencies), `${outputText}; return action`)(...Object.values(dependencies))
  }
  action('saveCalibration')({ preventDefault: noop })
  assert.deepEqual(applied, { pixelsPerUnit: 10, unit: 'µm' })
  assert.equal(collapsed, 1)
  action('applyCalibrationPreset')('camera')
  assert.deepEqual(applied, dependencies.savedCalibrationPresets[0].calibration)
  assert.equal(collapsed, 2)
  action('applyCalibrationPreset')('missing')
  assert.equal(collapsed, 2)
})

test('auto-detect precedes the detection settings and preview in visual and keyboard order', () => {
  let section
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some(attribute =>
      ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'aria-labelledby' && attribute.initializer?.text === 'detection-settings-title')) section = node
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(section)
  const children = section.children.filter(ts.isJsxElement)
  assert.match(children[0].openingElement.getText(source), /auto-detect-button/)
  assert.match(children[1].getText(source), /detection-settings-title/)
  assert.match(children[1].getText(source), /detection-preview-open/)
})

test('auto-detect uses a single measured box but still asks for a manual reference without one', () => {
  let start
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'startAutoDetect') start = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(start)
  const { outputText } = ts.transpileModule(`const start = ${start.getText(source)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  const rect = { centerX: 30, centerY: 40, width: 20, height: 10, angle: 0 }
  for (const [measurements, learnedExpected] of [
    [[], false],
    [[{ kind: 'distance' }], false],
    [[{ kind: 'box', rect }], true],
  ]) {
    let reference = null
    let selecting = false
    const deps = {
      calibration: {}, detecting: false, matchingBusy: false, isMobile: false, mobileDetectionStage: 'default', measurements, LEARNED_REFERENCE_MINIMUM,
      resetAutoDetect() {}, setMobilePanel() {}, setTool() {}, setCalibrationDraft() {}, setStatus() {},
      learnedReferenceBoxes: boxes => ({ rect: boxes[0], sampleRects: boxes, knownRects: boxes }),
      setSporeReference: value => { reference = value },
      setSelectingReference: value => { selecting = value },
    }
    new Function(...Object.keys(deps), `${outputText}; return start`)(...Object.values(deps))()
    assert.equal(selecting, !learnedExpected)
    if (learnedExpected) {
      assert.equal(reference.source, 'learned')
      assert.deepEqual(reference.sampleRects, [rect])
      assert.deepEqual(reference.knownRects, [rect])
    } else assert.equal(reference, null)
  }
})

test('desktop multi-pipeline control updates settings and is hidden on mobile', () => {
  let control
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === 'label') {
      const className = node.openingElement.attributes.properties.find(attribute =>
        ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'className')
      const value = className?.initializer?.text ?? ''
      if (value.split(' ').includes('learned-multi-pipeline-control')) control = node
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(control)
  const condition = control.parent.left.getText(source)
  const visible = new Function('boxMeasurements', 'LEARNED_REFERENCE_MINIMUM', 'selectingReference', `return Boolean(${condition})`)
  for (const count of [0, 1, 4]) {
    assert.equal(visible(Array(count), LEARNED_REFERENCE_MINIMUM, false), count >= 1, `${count} boxes`)
  }
  assert.equal(visible([{}], LEARNED_REFERENCE_MINIMUM, true), false)
  const input = control.children.find(ts.isJsxSelfClosingElement)
  const checked = input.attributes.properties.find(attribute => attribute.name?.getText(source) === 'checked')
  const onChange = input.attributes.properties.find(attribute => attribute.name?.getText(source) === 'onChange')
  assert.equal(checked.initializer.expression.getText(source), '!!matchingSettings.multiPipeline')
  const { outputText } = ts.transpileModule(`const change = ${onChange.initializer.expression.getText(source)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  let settings = { multiPipeline: false, smoothing: 3 }
  const change = new Function('setMatchingSettings', `${outputText}; return change`)(update => { settings = update(settings) })
  change({ target: { checked: true } })
  assert.deepEqual(settings, { multiPipeline: true, smoothing: 3 })
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.match(css, /\.learned-multi-pipeline-control,\s*\.desktop-multi-pipeline-control\s*\{\s*display:\s*none;/)
})

test('box editor deletion removes only the saved measurement and is unavailable for drafts or references', () => {
  let deleteAttribute
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'onDelete') deleteAttribute = node
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(deleteAttribute)
  const expression = deleteAttribute.initializer.expression.getText(source)
  const { outputText } = ts.transpileModule(`function action(selectingReference, boxEditor, calibration, setMeasurements, setBoxEditor, setStatus) { return (${expression}) }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  const createAction = new Function(`${outputText}; return action`)()
  const original = [{ id: 1, name: 'B1' }, { id: 2, name: 'B2' }, { id: 3, name: 'B3' }]
  let measurements = original
  let editor = { measurementId: 2 }
  let statusText
  const remove = createAction(false, editor, {}, update => { measurements = update(measurements) }, value => { editor = value }, value => { statusText = value })
  assert.equal(typeof remove, 'function')
  remove()
  assert.deepEqual(measurements, [original[0], original[2]])
  assert.equal(original.length, 3)
  assert.equal(editor, null)
  assert.equal(statusText, 'Measurement deleted')
  const unused = () => { throw new Error('Unexpected deletion') }
  assert.equal(createAction(false, { measurementId: null }, {}, unused, unused, unused), undefined)
  assert.equal(createAction(true, { measurementId: 2 }, {}, unused, unused, unused), undefined)
  assert.equal(createAction(false, { measurementId: 2 }, null, unused, unused, unused), undefined)
  const editorDeclaration = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'BoxEditorDialog')
  assert.ok(editorDeclaration.getText(source).includes("onClick={onClose}>{t('Cancel')}"))
  assert.ok(editorDeclaration.getText(source).includes("onClick={onAccept}"))
})

test('opening, accepting or cancelling box edits preserves the active tool', () => {
  const declarations = new Map()
  let closeExpression
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ['openMeasurementEditor', 'acceptBoxEdit'].includes(node.name.text)) {
      declarations.set(node.name.text, node.initializer.getText(source))
    }
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'BoxEditorDialog') {
      closeExpression = node.attributes.properties.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'onClose')?.initializer.expression.getText(source)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(closeExpression)
  const action = (expression, dependencies) => {
    const { outputText } = ts.transpileModule(`const action = ${expression}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
    return new Function(...Object.keys(dependencies), `${outputText}; return action`)(...Object.values(dependencies))
  }
  const rect = { centerX: 20, centerY: 20, width: 10, height: 8, angle: 0 }
  for (const originalTool of ['measure', 'select', 'pan', 'calibrate']) {
    for (const outcome of ['accept', 'cancel']) {
      let tool = originalTool
      let editor
      let measurements = [{ id: 1, kind: 'box', objectId: 'original', rect, name: 'B1' }]
      const dependencies = {
        calibration: { pixelsPerUnit: 1, unit: 'µm' },
        longAxisFirst: value => value,
        setSelectingReference: () => {},
        setTool: value => { tool = value },
        setBoxEditor: value => { editor = value },
        setStatus: () => {},
      }
      action(declarations.get('openMeasurementEditor'), dependencies)(measurements[0])
      assert.equal(tool, originalTool)
      const resized = { ...rect, width: 14 }
      editor = { ...editor, rect: resized }
      const editorDependencies = {
        ...dependencies,
        boxEditor: editor,
        editingReviewId: null,
        selectingReference: false,
        measurements,
        setMeasurements: update => { measurements = update(measurements) },
        formatLength: value => String(value),
      }
      action(outcome === 'accept' ? declarations.get('acceptBoxEdit') : closeExpression, editorDependencies)()
      assert.equal(tool, originalTool, `${originalTool} after ${outcome}`)
      assert.equal(editor, null)
      assert.deepEqual(measurements[0].rect, outcome === 'accept' ? resized : rect)
    }
  }

  let tool = 'measure'
  let measurements = []
  const manualBox = { objectId: 'manual-1', measurementId: null, rect }
  action(declarations.get('acceptBoxEdit'), {
    calibration: { pixelsPerUnit: 1, unit: 'µm' },
    boxEditor: manualBox,
    editingReviewId: null,
    selectingReference: false,
    measurements,
    longAxisFirst: value => value,
    setMeasurements: update => { measurements = update(measurements) },
    setBoxEditor: () => {},
    setTool: value => { tool = value },
    setStatus: () => {},
    formatLength: value => String(value),
  })()
  assert.equal(tool, 'measure')
  assert.equal(measurements.length, 1)
  assert.deepEqual(measurements[0].rect, rect)
})

test('touch box handles retain usable screen sizes as the canvas changes size', () => {
  const definition = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'boxEditorHandleMetrics')
  assert.ok(definition)
  const { outputText } = ts.transpileModule(definition.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
  const metrics = new Function(`${outputText}; return boxEditorHandleMetrics`)()
  for (const width of [280, 500, 800]) {
    const result = metrics(960, width, true)
    for (const [actual, expected] of [[result.resizeSize, 16], [result.rotateRadius, 10], [result.hitRadius, 22], [result.rotationOffset, 32]]) {
      assert.ok(Math.abs(actual * width / 960 - expected) < 1e-9)
    }
  }
  assert.deepEqual(metrics(960, 800, false), { resizeSize: 14, rotateRadius: 8, hitRadius: 26, rotationOffset: 28, viewportInset: 32, strokeWidth: 1.5 })
})
