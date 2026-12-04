import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { analyzeDataset, analyzeReviewRegression, assertReviewRegression, associateBoxes, boxIou, comparePreprocessing, compareReviewRegression, loadDataset, quantile, reportMarkdown, reviewRegressionBaseline, reviewRegressionFailures, reviewRegressionReferences } from '../scripts/tuneSpores.mjs'

const cv = await createRequire(import.meta.url)('../vendor/opencv.js')
const box = { centerX: 60.5, centerY: 70.5, width: 48, height: 24, angle: 0 }

test('rotated IoU distinguishes identical, disjoint and differently rotated boxes', () => {
  assert.ok(Math.abs(boxIou(cv, box, box) - 1) < 1e-6)
  assert.equal(boxIou(cv, box, { ...box, centerX: 160 }), 0)
  assert.ok(Math.abs(boxIou(cv, box, { ...box, angle: 90 }) - 1 / 3) < 1e-6)
})

test('one-to-one association does not count duplicates and finds maximum recovery', () => {
  assert.equal(associateBoxes(cv, [box, box], [box]).length, 1)
  const other = { ...box, centerX: box.centerX + 20 }
  const shared = { ...box, centerX: box.centerX + 10 }
  assert.equal(associateBoxes(cv, [shared, box], [box, other]).length, 2)
})

test('quantiles interpolate without changing observations and handle no observations', () => {
  const values = [4, 1, 3, 2]
  assert.equal(quantile(values, 0.5), 2.5)
  assert.deepEqual(values, [4, 1, 3, 2])
  assert.equal(quantile([], 0.95), null)
})

test('offline analysis uses shared matcher and excludes the selected reference from recall', async () => {
  const width = 240
  const height = 140
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = [60, 180].some(centerX => ((x - centerX) / 24) ** 2 + ((y - 70) / 12) ** 2 <= 1)
      const offset = (y * width + x) * 4
      data.fill(inside ? 40 : 220, offset, offset + 3)
      data[offset + 3] = 255
    }
  }
  const sets = [{ name: 'Synthetic', path: 'synthetic', items: [{
    path: 'synthetic/items/item_001', imageName: 'synthetic.png', png: { width, height, data },
    boxes: [{ id: 1, box }, { id: 2, box: { ...box, centerX: 180.5 } }],
  }] }]
  const report = await analyzeDataset(sets)
  assert.ok(reportMarkdown(report).includes('Evaluated candidate preprocessing: combined; illumination correction disabled'))
  assert.ok(reportMarkdown(report).includes('Browser Auto-detect uses illumination-corrected adaptive preprocessing'))
  assert.equal(report.summary.positives, 2)
  assert.equal(report.summary.baselineRecall, 1)
  assert.equal(report.images[0].pairs.length, 2)
  assert.equal(report.images[0].trials.length, 2)
  assert.equal(report.images[0].trials[0].eligible, 1)
  assert.deepEqual(report.images[0].trials[0].recoveredIds, [2])
  assert.equal(report.heldOut[0].positiveOnlyLimits.qTolerance, null)
  const stress = await analyzeDataset([{ ...sets[0], evaluationGroup: 'stress', evaluationNote: 'Spiny spores' }])
  assert.equal(stress.summary.baselineRecall, 1)
  assert.equal(stress.summary.standardSetRecall, null)
  assert.equal(stress.sets[0].evaluationNote, 'Spiny spores')
  const traced = await analyzeDataset(sets, { stages: true })
  assert.deepEqual(traced.images[0].trials.map(trial => trial.matches), report.images[0].trials.map(trial => trial.matches))
  for (const value of Object.values(traced.summary.stageRecall)) assert.equal(value, 1)
  assert.equal(traced.images[0].trials[0].stages.targets[0].firstMissingStage, null)
  assert.equal(traced.images[0].trials[0].stages.targets[0].recovered, true)
  assert.equal(traced.images[0].trials[0].stages.targets[0].failure, null)
  const clippedWidth = 200
  const clippedData = new Uint8Array(clippedWidth * height * 4)
  for (let row = 0; row < height; row += 1) clippedData.set(data.subarray(row * width * 4, (row * width + clippedWidth) * 4), row * clippedWidth * 4)
  const clippedSets = [{ ...sets[0], items: [{ ...sets[0].items[0], png: { width: clippedWidth, height, data: clippedData } }] }]
  const clipped = await analyzeDataset(clippedSets, { stages: true })
  const missed = clipped.images[0].trials[0].stages.targets[0]
  assert.equal(missed.firstMissingStage, 'framePassed')
  assert.equal(missed.failure.reason, 'frame')
  assert.equal(missed.recovered, false)
  const featuresOnly = await analyzeDataset(sets, { baseline: false })
  assert.equal(featuresOnly.summary.baselineRecall, null)
  assert.equal(featuresOnly.images[0].pairs.length, 2)
  const comparison = await comparePreprocessing(sets, { stages: true })
  assert.equal(comparison.length, 6)
  assert.deepEqual(comparison[0].report.images[0].trials.map(trial => trial.matches), report.images[0].trials.map(trial => trial.matches))
  assert.equal(comparison[0].summary.gainedTargetComparisons, 0)
  assert.equal(comparison[0].summary.additionalUnreviewedPerReference, 0)
  for (const variant of comparison) {
    assert.deepEqual(variant.report.currentLimits, report.currentLimits)
    assert.ok(variant.summary.recall >= 0 && variant.summary.recall <= 1)
    assert.deepEqual(variant.report.images[0].positives, report.images[0].positives)
  }
})

test('review regression tries every spore as the first reference and applies iterative review', async () => {
  const width = 240
  const height = 140
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = [60, 180].some(centerX => ((x - centerX) / 24) ** 2 + ((y - 70) / 12) ** 2 <= 1)
      const offset = (y * width + x) * 4
      data.fill(inside ? 40 : 220, offset, offset + 3)
      data[offset + 3] = 255
    }
  }
  const sets = [{ name: 'Synthetic', path: 'synthetic', items: [{
    path: 'synthetic/items/item_001', imageName: 'synthetic.png', png: { width, height, data },
    boxes: [{ id: 1, name: 'B1', box }, { id: 2, name: 'B2', box: { ...box, centerX: 180.5 } }],
  }] }]

  const messages = []
  const report = await analyzeReviewRegression(sets, { progress: message => messages.push(message) })
  assert.equal(report.summary.trials, 2)
  assert.deepEqual(report.images[0].trials.map(trial => trial.referenceId), [1, 2])
  assert.ok(messages.some(message => /Extracting features for 2 marked spores/.test(message)))
  for (const trial of report.images[0].trials) {
    const reference = `Reference ${trial.referenceId}/2 (id ${trial.referenceId})`
    assert.ok(messages.some(message => message.includes(`${reference}: starting`)))
    assert.equal(messages.filter(message => message.includes(reference) && message.endsWith('detecting...')).length, trial.passes.length)
    assert.ok(messages.some(message => message.includes(`${reference}: complete, 2/2 confirmed`)))
    assert.deepEqual(trial.missedIds, [])
    assert.deepEqual(trial.confirmedIds.sort(), [1, 2])
    assert.ok(trial.passes.some(pass => pass.phase === 'tentative'))
    assert.equal(trial.passes.at(-1).accepted.length, 0)
    assert.equal(trial.passes.at(-1).rejected, 0)
  }
  const baseline = reviewRegressionBaseline(report)
  assert.doesNotThrow(() => assertReviewRegression(report, baseline))
  const selection = { version: 1, images: { 'synthetic/items/item_001': { B1: 1 } } }
  const referenceIds = reviewRegressionReferences(sets, selection)
  const selected = await analyzeReviewRegression(sets, { referenceIds })
  assert.equal(selected.summary.trials, 1)
  assert.equal(selected.summary.positives, 2)
  assert.deepEqual(selected.images[0].trials[0].confirmedIds.sort(), [1, 2])
  assert.equal(selected.images[0].trials[0].referenceId, 1)
  assert.deepEqual(compareReviewRegression(selected, baseline, referenceIds), { failures: [], improvements: [] })
  const missingSelectedBaseline = structuredClone(baseline)
  delete missingSelectedBaseline.images[report.images[0].path].trials[1]
  assert.match(compareReviewRegression(selected, missingSelectedBaseline, referenceIds).failures[0], /Changed references/)
  for (const invalid of [
    { version: 1, images: {} },
    { version: 1, images: { 'synthetic/items/item_001': {} } },
    { version: 1, images: { 'synthetic/items/item_001': { B1: 2 } } },
    { version: 1, images: { 'synthetic/items/item_001': { B1: 1, B2: 1 } } },
    { version: 1, images: { 'synthetic/items/item_001': { B1: 1 }, extra: { B1: 1 } } },
  ]) assert.throws(() => reviewRegressionReferences(sets, invalid), /reference selection|Select at least one/i)
  const changed = structuredClone(report)
  changed.images[0].trials[0].recovered -= 1
  changed.images[0].trials[1].rejectionExamples += 1
  const failures = reviewRegressionFailures(changed, baseline)
  assert.equal(failures.length, 2)
  assert.match(failures[0], /reference 1: recovered 1; baseline requires 2/)
  assert.match(failures[1], /reference 2: reviewed 1 false proposals; baseline allows 0/)
  assert.throws(() => assertReviewRegression(changed, baseline), /reference 1[\s\S]*reference 2/)
  const mixedBaseline = structuredClone(baseline)
  mixedBaseline.images[report.images[0].path].trials[2].minimumRecovered -= 1
  mixedBaseline.images[report.images[0].path].trials[1].maximumRejections += 2
  const comparison = compareReviewRegression(changed, mixedBaseline)
  assert.equal(comparison.failures.length, 2)
  assert.equal(comparison.improvements.length, 2)
  assert.match(comparison.improvements[0], /reference 1: reviewed 0 false proposals; baseline allows 2 \(2 fewer\)/)
  assert.match(comparison.improvements[1], /reference 2: recovered 2; baseline requires 1 \(\+1\)/)
  assert.deepEqual(compareReviewRegression(report, baseline), { failures: [], improvements: [] })
  delete mixedBaseline.images[report.images[0].path].trials[2]
  const missingReference = compareReviewRegression(changed, mixedBaseline)
  assert.ok(missingReference.failures.some(failure => failure.includes('Changed references')))
  assert.equal(missingReference.improvements.length, 1)
  assert.match(missingReference.improvements[0], /reference 1:/)
  baseline.images[report.images[0].path].trials[1].minimumRecovered += 1
  assert.throws(() => assertReviewRegression(report, baseline), /recovered 2/)
})

test('regression CLI uses its own dataset and accepts one or more sets', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spore-regression-'))
  const script = fileURLToPath(new URL('../scripts/tuneSpores.mjs', import.meta.url))
  const createSet = (parent, name, measurements = [{ id: 1, name: 'B1', kind: 'box', rect: box }]) => {
    const setDirectory = join(directory, parent, name)
    const itemDirectory = join(setDirectory, 'items', 'item_001')
    mkdirSync(itemDirectory, { recursive: true })
    const png = new PNG({ width: 240, height: 140 })
    for (let y = 0; y < png.height; y += 1) {
      for (let x = 0; x < png.width; x += 1) {
        const inside = ((x - 60) / 24) ** 2 + ((y - 70) / 12) ** 2 <= 1
        const offset = (y * png.width + x) * 4
        png.data.fill(inside ? 40 : 220, offset, offset + 3)
        png.data[offset + 3] = 255
      }
    }
    writeFileSync(join(setDirectory, 'project_manifest.json'), JSON.stringify({ format: 'mycrometer', version: 1, kind: 'set', name, items: [{ path: 'items/item_001' }] }))
    writeFileSync(join(itemDirectory, 'metadata.json'), JSON.stringify({ imageName: `${name}.png`, imageWidth: png.width, imageHeight: png.height, measurements }))
    writeFileSync(join(itemDirectory, 'image.png'), PNG.sync.write(png))
    const referencesPath = join(directory, parent, 'references.json')
    const selection = existsSync(referencesPath) ? JSON.parse(readFileSync(referencesPath, 'utf8')) : { version: 1, images: {} }
    selection.images[`${name}/items/item_001`] = Object.fromEntries(measurements.filter(item => item.kind === 'box').map(item => [item.name, item.id]))
    writeFileSync(referencesPath, JSON.stringify(selection))
  }
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' })
  const successful = (...args) => {
    const result = run(...args)
    assert.equal(result.status, 0, result.stderr)
    return result
  }
  try {
    createSet('regression-testsets', 'first')
    createSet('measurements', 'tuning-only')
    const initial = successful('--review-regression', '--update-regression-baseline')
    assert.match(initial.stderr, /Reference 1\/1 \(id 1\), pass 1 \(manual reference\): detecting/)
    assert.match(initial.stderr, /Reference 1\/1 \(id 1\): complete/)
    let report = JSON.parse(readFileSync(join(directory, 'tuning-results', 'review-regression.json'), 'utf8'))
    assert.deepEqual(report.images.map(image => image.set), ['first'])
    successful('--review-regression')

    createSet('regression-testsets', 'second')
    const mismatch = run('--review-regression')
    assert.notEqual(mismatch.status, 0)
    assert.match(mismatch.stderr, /Changed regression images/)
    assert.match(mismatch.stderr, /Better than baseline: no improved metrics/)
    successful('--review-regression', '--update-regression-baseline')
    successful('--review-regression')
    report = JSON.parse(readFileSync(join(directory, 'tuning-results', 'review-regression.json'), 'utf8'))
    assert.deepEqual(report.images.map(image => image.set), ['first', 'second'])

    const baselinePath = join(directory, 'detection-regression.json')
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
    for (const image of Object.values(baseline.images)) image.trials['1'].minimumRecovered += 1
    baseline.images['first/items/item_001'].trials['1'].maximumRejections += 1
    writeFileSync(baselinePath, JSON.stringify(baseline))
    const failures = run('--review-regression')
    assert.equal(failures.status, 1)
    assert.match(failures.stdout, /Detection regression statistics: 2 sets, 2 images, 2 marked spores, 2 trials/)
    assert.match(failures.stdout, /first\/items\/item_001[\s\S]*Reference 1: 1\/1 recovered/)
    assert.match(failures.stdout, /second\/items\/item_001[\s\S]*Reference 1: 1\/1 recovered/)
    assert.match(failures.stdout, /Report: .*review-regression\.json/)
    assert.match(failures.stderr, /Detection regression failed: 2 baseline violations/)
    assert.match(failures.stderr, /first\/items\/item_001, reference 1: recovered 1; baseline requires 2/)
    assert.match(failures.stderr, /second\/items\/item_001, reference 1: recovered 1; baseline requires 2/)
    assert.match(failures.stderr, /Better than baseline: 1 improved metric/)
    assert.match(failures.stderr, /first\/items\/item_001, reference 1: reviewed 0 false proposals; baseline allows 1 \(1 fewer\)/)
    assert.doesNotMatch(failures.stderr, /Error:|at assertReviewRegression/)
    assert.equal(JSON.parse(readFileSync(join(directory, 'tuning-results', 'review-regression.json'), 'utf8')).images.length, 2)

    successful('--review-regression', '--input', 'measurements', '--regression-baseline', 'other-baseline.json', '--update-regression-baseline')
    report = JSON.parse(readFileSync(join(directory, 'tuning-results', 'review-regression.json'), 'utf8'))
    assert.deepEqual(report.images.map(image => image.set), ['tuning-only'])
    successful('--features-only')
    const tuningReport = JSON.parse(readFileSync(join(directory, 'tuning-results', 'report.json'), 'utf8'))
    assert.deepEqual(tuningReport.images.map(image => image.set), ['tuning-only'])

    createSet('selected', 'choice', [
      { id: 1, name: 'B1', kind: 'box', rect: box },
      { id: 2, name: 'B2', kind: 'box', rect: { ...box, centerX: 180.5 } },
    ])
    const selectionPath = join(directory, 'selected', 'references.json')
    writeFileSync(selectionPath, JSON.stringify({ version: 1, images: { 'choice/items/item_001': { B1: 1 } } }))
    const selectedRun = successful('--review-regression', '--input', 'selected', '--regression-baseline', 'selected-baseline.json', '--update-regression-baseline')
    assert.match(selectedRun.stdout, /1 images, 2 marked spores, 1 trials/)
    const selectedReport = JSON.parse(readFileSync(join(directory, 'tuning-results', 'review-regression.json'), 'utf8'))
    assert.deepEqual(selectedReport.images[0].trials.map(trial => trial.referenceId), [1])
    const selectedBaselinePath = join(directory, 'selected-baseline.json')
    const selectedBaseline = JSON.parse(readFileSync(selectedBaselinePath, 'utf8'))
    selectedBaseline.images['choice/items/item_001'].trials[2] = { minimumRecovered: 2, maximumRejections: 0 }
    writeFileSync(selectedBaselinePath, JSON.stringify(selectedBaseline))
    assert.match(successful('--review-regression', '--input', 'selected', '--regression-baseline', 'selected-baseline.json').stdout, /Detection regression passed/)

    createSet('regression-testsets', 'unmarked', [])
    const unmarked = run('--review-regression', '--update-regression-baseline')
    assert.notEqual(unmarked.status, 0)
    assert.match(unmarked.stderr, /Regression image has no marked spores: unmarked/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('dataset loader normalizes exported boxes and analysis rejects image dimension mismatches', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spore-tuning-'))
  const setDirectory = join(directory, 'example-set')
  const itemDirectory = join(setDirectory, 'items', 'item_001')
  mkdirSync(itemDirectory, { recursive: true })
  const metadata = { imageName: 'example.png', imageWidth: 240, imageHeight: 140, measurements: [{ id: 1, kind: 'box', rect: { ...box, width: 24, height: 48 } }] }
  try {
    writeFileSync(join(setDirectory, 'project_manifest.json'), JSON.stringify({ format: 'mycrometer', version: 1, kind: 'set', name: 'Example', items: [{ path: 'items/item_001' }] }))
    writeFileSync(join(itemDirectory, 'metadata.json'), JSON.stringify(metadata))
    writeFileSync(join(itemDirectory, 'image.png'), PNG.sync.write(new PNG({ width: 240, height: 140 })))
    const sets = loadDataset(directory)
    assert.equal(sets.length, 1)
    assert.equal(sets[0].items[0].boxes[0].box.width, 48)
    assert.equal(sets[0].items[0].boxes[0].box.height, 24)
    assert.equal(sets[0].items[0].png, undefined)
    writeFileSync(join(directory, 'evaluation.json'), JSON.stringify({ version: 1, excludedImages: {}, stressSets: { 'example-set': 'Spiny spores' } }))
    const profiled = loadDataset(directory)
    assert.equal(profiled[0].evaluationGroup, 'stress')
    assert.equal(profiled[0].evaluationNote, 'Spiny spores')
    const secondDirectory = join(setDirectory, 'items', 'item_002')
    mkdirSync(secondDirectory, { recursive: true })
    writeFileSync(join(secondDirectory, 'metadata.json'), JSON.stringify(metadata))
    writeFileSync(join(secondDirectory, 'image.png'), PNG.sync.write(new PNG({ width: 240, height: 140 })))
    writeFileSync(join(setDirectory, 'project_manifest.json'), JSON.stringify({ format: 'mycrometer', version: 1, kind: 'set', name: 'Example', items: [{ path: 'items/item_001' }, { path: 'items/item_002' }] }))
    writeFileSync(join(directory, 'evaluation.json'), JSON.stringify({ version: 1, excludedImages: { 'example-set/items/item_001': 'Poor image' }, stressSets: {} }))
    const excluded = loadDataset(directory)
    assert.equal(excluded[0].items.length, 1)
    assert.equal(excluded[0].items[0].path, 'example-set/items/item_002')
    assert.deepEqual(excluded.evaluation.excludedImages, [{ path: 'example-set/items/item_001', reason: 'Poor image' }])
    rmSync(join(directory, 'evaluation.json'))
    metadata.imageWidth = 241
    writeFileSync(join(itemDirectory, 'metadata.json'), JSON.stringify(metadata))
    await assert.rejects(() => analyzeDataset(loadDataset(directory)), /dimensions disagree/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})