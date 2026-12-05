import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const app = ts.createSourceFile('App.tsx', readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const geometrySource = readFileSync(new URL('../src/boxGeometry.ts', import.meta.url), 'utf8')
const { outputText: geometryOutput } = ts.transpileModule(geometrySource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const geometryModule = { exports: {} }
new Function('module', 'exports', geometryOutput)(geometryModule, geometryModule.exports)

const helperNames = ['sourceToEditorView', 'editorViewToSource', 'editorViewRotation']
const helperDeclarations = helperNames.map(name => {
  const declaration = app.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name)
  assert.ok(declaration, `Expected ${name} helper`)
  return declaration.getText(app)
})
const { outputText: helperOutput } = ts.transpileModule(helperDeclarations.join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
})
const helpers = new Function('longAxisFirst', `${helperOutput}; return { sourceToEditorView, editorViewToSource, editorViewRotation }`)(
  geometryModule.exports.longAxisFirst,
)

test('editor view rotation aligns a box long axis horizontally', () => {
  const box = { centerX: 120, centerY: 80, width: 12, height: 30, angle: 31 }
  const oriented = geometryModule.exports.longAxisFirst(box)
  const rotation = helpers.editorViewRotation(box)
  const transform = {
    anchorX: box.centerX, anchorY: box.centerY, rotation,
    cropX: 0, cropY: 0, scale: 1, offsetX: 0, offsetY: 0,
  }
  const radians = oriented.angle * Math.PI / 180
  const endpoint = helpers.sourceToEditorView({
    x: box.centerX + Math.cos(radians) * oriented.width / 2,
    y: box.centerY + Math.sin(radians) * oriented.width / 2,
  }, transform)
  assert.ok(Math.abs(endpoint.y) < 1e-10)
  assert.ok(endpoint.x > 0)
})

test('editor view coordinate conversion remains reversible at any view rotation', () => {
  for (const rotation of [-2.4, -0.5, 0, 0.8, 2.7]) {
    const transform = {
      anchorX: 145, anchorY: 72, rotation,
      cropX: -45, cropY: -30, scale: 3.2, offsetX: 104, offsetY: 61,
    }
    const sourcePoint = { x: 138.5, y: 95.25 }
    const viewPoint = helpers.sourceToEditorView(sourcePoint, transform)
    const mappedBack = helpers.editorViewToSource(viewPoint, transform)
    assert.ok(Math.abs(mappedBack.x - sourcePoint.x) < 1e-10)
    assert.ok(Math.abs(mappedBack.y - sourcePoint.y) < 1e-10)
  }
})
