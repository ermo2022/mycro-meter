import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectApis, root, verifyInventory } from '../scripts/opencv-inventory.mjs'

test('checked-in OpenCV matches the source inventory and build recipe', () => {
  verifyInventory()
})

test('OpenCV bash wrapper verifies freshness and stops on setup, build, or validation failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mycrometer opencv wrapper-'))
  try {
    for (const scenario of [
      { name: 'fresh', verify: 0, expected: 0 },
      { name: 'stale', verify: 1, expected: 0 },
      { name: 'setup failure', verify: 1, setup: 12, expected: 12 },
      { name: 'build failure', verify: 1, build: 23, expected: 23 },
      { name: 'validation failure', verify: 1, validation: 34, expected: 34 },
    ]) {
      const project = join(directory, scenario.name)
      const bin = join(project, 'bin')
      const sdk = join(project, 'extern/emsdk')
      mkdirSync(bin, { recursive: true })
      mkdirSync(sdk, { recursive: true })
      mkdirSync(join(project, 'extern/opencv'))
      copyFileSync(join(root, 'build-opencv.bash'), join(project, 'build-opencv.bash'))
      const executable = (path, content) => writeFileSync(path, `#!/bin/bash\nset -e\n${content}\n`, { mode: 0o755 })
      executable(join(bin, 'node'), `
case "$1" in
  */opencv-inventory.mjs) echo verify >> "$CALLS"; exit "$VERIFY_STATUS" ;;
  */validate-opencv.mjs) echo validate >> "$CALLS"; exit "$VALIDATION_STATUS" ;;
  *) exit 99 ;;
esac`)
      executable(join(sdk, 'emsdk'), 'echo "emsdk $*" >> "$CALLS"; exit "$SETUP_STATUS"')
      writeFileSync(join(sdk, 'emsdk_env.sh'), 'export WRAPPER_SDK_ACTIVE=1\n')
      executable(join(bin, 'git'), 'echo "git $*" >> "$CALLS"')
      executable(join(bin, 'emcc'), 'test "$WRAPPER_SDK_ACTIVE" = 1; echo emcc >> "$CALLS"')
      executable(join(bin, 'npm'), `
test "$PWD" = "$PROJECT"
test "$OPENCV_SOURCE" = "$PROJECT/extern/opencv"
test -d "$OPENCV_BUILD_DIR"
echo "npm $*" >> "$CALLS"
echo "$OPENCV_BUILD_DIR" > "$PROJECT/build-directory"
exit "$BUILD_STATUS"`)
      const callsPath = join(project, 'calls')
      const result = spawnSync('bash', [join(project, 'build-opencv.bash')], {
        cwd: tmpdir(),
        encoding: 'utf8',
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, PROJECT: project, CALLS: callsPath,
          VERIFY_STATUS: String(scenario.verify), SETUP_STATUS: String(scenario.setup ?? 0),
          BUILD_STATUS: String(scenario.build ?? 0), VALIDATION_STATUS: String(scenario.validation ?? 0),
        },
      })
      assert.ifError(result.error)
      assert.equal(result.status, scenario.expected, `${scenario.name}: ${result.stdout}\n${result.stderr}`)
      const calls = readFileSync(callsPath, 'utf8').trim().split('\n')
      if (scenario.name === 'fresh') {
        assert.deepEqual(calls, ['verify'])
      } else if (scenario.setup) {
        assert.deepEqual(calls, ['verify', 'emsdk install 4.0.17'])
      } else {
        assert.deepEqual(calls, [
          'verify', 'emsdk install 4.0.17', 'emsdk activate 4.0.17',
          'emcc', 'git checkout --detach tags/5.0.0', 'npm run build:opencv',
          ...(scenario.build ? [] : ['validate']),
        ])
        const buildDirectory = readFileSync(join(project, 'build-directory'), 'utf8').trim()
        assert.equal(existsSync(buildDirectory), scenario.expected !== 0, scenario.name)
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('inventory follows typed and JavaScript aliases and rejects dynamic access', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mycrometer-opencv-test-'))
  const typescript = join(directory, 'fixture.ts')
  const javascript = join(directory, 'fixture.mjs')
  const detection = join(root, 'src/objectDetection.ts')
  const modulePath = join(root, 'node_modules/@techstark/opencv-js')
  try {
    writeFileSync(typescript, `declare const cv: typeof import(${JSON.stringify(modulePath)});\nconst alias = cv;\nalias.Mat; alias['cvtColor'];\n`)
    writeFileSync(javascript, 'function use(cv) { const other = cv; other.threshold; }\n')
    const apis = collectApis([detection, typescript], [javascript])
    assert.ok(apis.includes('Mat'))
    assert.ok(apis.includes('cvtColor'))
    assert.ok(apis.includes('threshold'))

    writeFileSync(javascript, 'function use(cv, key) { const other = cv; return other[key]; }\n')
    assert.throws(() => collectApis([detection, typescript], [javascript]), /dynamic OpenCV property access/)
    writeFileSync(javascript, '')
    writeFileSync(typescript, `declare const cv: typeof import(${JSON.stringify(modulePath)});\nconst unsafe = cv as any;\n`)
    assert.throws(() => collectApis([detection, typescript], [javascript]), /casting OpenCV to any or unknown/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
