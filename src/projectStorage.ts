import localforage from 'localforage'
import { imageRecordCsv, measurementSetCsv, units, validateImageMeasurementData, type ImageMeasurementData, type MeasurementSetImage, type Unit } from './measurementCsv'
import { measurementSetOverview } from './measurementSetOverview'
import { outlineThumbnailPoints } from './outlineShape'

export type StoredImageRecord = {
  id: string
  updatedAt: number
  imageBlob: Blob
  metadata: ImageMeasurementData
  csv: string
}
export type SetAttachment = {
  id: string
  name: string
  type: string
  blob: Blob
}
export type StoredMeasurementSet = {
  id: string
  name: string
  unit: Unit
  updatedAt: number
  imageRecordIdsList: string[]
  images: StoredImageRecord[]
  attachments: SetAttachment[]
}

export type CalibrationPreset = {
  id: string
  name: string
  calibration: { pixelsPerUnit: number; unit: Unit }
  updatedAt: number
}

const imageRecords = localforage.createInstance({ name: 'mycrometer', storeName: 'image_records_store', driver: localforage.INDEXEDDB })
const sets = localforage.createInstance({ name: 'mycrometer', storeName: 'sets_store', driver: localforage.INDEXEDDB })
const calibrationPresets = localforage.createInstance({ name: 'mycrometer', storeName: 'calibration_presets_store', driver: localforage.INDEXEDDB })
export const MAX_PROJECT_BYTES = 128 * 1024 * 1024
export const MAX_SET_ATTACHMENTS = 100
const MAX_PNG_BYTES = 128 * 1024 * 1024
let writes: Promise<unknown> = Promise.resolve()

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writes.then(operation)
  writes = result.catch(() => undefined)
  return result
}

export function createImageRecord(id: string, imageBlob: Blob, metadata: ImageMeasurementData): StoredImageRecord {
  return {
    id, imageBlob, metadata, updatedAt: Date.now(),
    csv: imageRecordCsv(metadata.measurements, metadata.calibration, metadata.imageName, { x: metadata.imageWidth, y: metadata.imageHeight }),
  }
}

export function saveImageRecord(record: StoredImageRecord) {
  return enqueue(async () => {
    const valid = await normalizeStoredImageRecord(record)
    if (!valid.metadata.calibration) return null
    return imageRecords.setItem(valid.id, valid)
  })
}

export function projectStorageBytes(record: StoredImageRecord | StoredMeasurementSet): number {
  const dataBytes = new Blob([JSON.stringify(record, (_key, value: unknown) => value instanceof Blob ? undefined : value)]).size
  const imageBytes = 'imageBlob' in record
    ? record.imageBlob.size
    : projectBinaryBytes(record.images, record.attachments ?? [])
  return dataBytes + imageBytes
}

export function projectBinaryBytes(images: readonly StoredImageRecord[], attachments: readonly SetAttachment[]): number {
  return images.reduce((total, image) => total + image.imageBlob.size, 0) +
    attachments.reduce((total, attachment) => total + attachment.blob.size, 0)
}

export function formatStorageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
}

export function saveSet(record: StoredMeasurementSet) {
  return enqueue(async () => sets.setItem(record.id, await normalizeStoredSet(record)))
}

export async function listProjects() {
  await writes
  const storedImageRecords: unknown[] = []
  const storedSets: unknown[] = []
  await imageRecords.iterate<unknown, void>((record) => { storedImageRecords.push(record) })
  await sets.iterate<unknown, void>((record) => { storedSets.push(record) })
  const imageRecordList: StoredImageRecord[] = []
  const setRecords: StoredMeasurementSet[] = []
  for (const record of storedImageRecords) imageRecordList.push(await normalizeStoredImageRecord(record))
  for (const record of storedSets) setRecords.push(await normalizeStoredSet(record))
  return {
    imageRecords: imageRecordList.sort((first, second) => second.updatedAt - first.updatedAt),
    sets: setRecords.sort((first, second) => second.updatedAt - first.updatedAt),
  }
}

export function deleteProject(id: string, kind: 'image-record' | 'set') {
  return enqueue(() => (kind === 'image-record' ? imageRecords : sets).removeItem(id))
}

export function deleteProjects(projects: { id: string; kind: 'image-record' | 'set' }[]) {
  return enqueue(async () => {
    for (const project of projects) {
      await (project.kind === 'image-record' ? imageRecords : sets).removeItem(project.id)
    }
  })
}

function normalizeCalibrationPreset(value: unknown): CalibrationPreset {
  if (!value || typeof value !== 'object') throw new Error('Invalid calibration preset')
  const preset = value as CalibrationPreset
  if (typeof preset.id !== 'string' || preset.id.length === 0 || preset.id.length > 256 ||
    typeof preset.name !== 'string' || preset.name.trim().length === 0 || preset.name.length > 100 ||
    !Number.isFinite(preset.updatedAt) || preset.updatedAt <= 0 ||
    !preset.calibration || !Number.isFinite(preset.calibration.pixelsPerUnit) || preset.calibration.pixelsPerUnit <= 0 ||
    !units.includes(preset.calibration.unit)) throw new Error('Invalid calibration preset')
  return { ...preset, name: preset.name.trim() }
}

export async function listCalibrationPresets(): Promise<CalibrationPreset[]> {
  await writes
  const presets: CalibrationPreset[] = []
  await calibrationPresets.iterate<unknown, void>((value) => { presets.push(normalizeCalibrationPreset(value)) })
  return presets.sort((first, second) => second.updatedAt - first.updatedAt)
}

export function saveCalibrationPreset(preset: CalibrationPreset) {
  return enqueue(async () => {
    const valid = normalizeCalibrationPreset(preset)
    const existing: CalibrationPreset[] = []
    await calibrationPresets.iterate<unknown, void>((value) => { existing.push(normalizeCalibrationPreset(value)) })
    const duplicate = existing.find((entry) => entry.id !== valid.id && entry.name.toLocaleLowerCase() === valid.name.toLocaleLowerCase())
    if (duplicate) throw new Error('Calibration preset name already exists')
    await calibrationPresets.setItem(valid.id, valid)
    return valid
  })
}

export function deleteCalibrationPreset(id: string) {
  return enqueue(() => calibrationPresets.removeItem(id))
}

export function validateMetadata(value: unknown): asserts value is ImageMeasurementData {
  validateImageMeasurementData(value)
}

export async function validatePng(blob: Blob, metadata: ImageMeasurementData) {
  if (blob.size > MAX_PNG_BYTES || blob.size < 33) throw new Error('Invalid PNG size')
  const header = new DataView(await blob.slice(0, 33).arrayBuffer())
  if (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452 ||
    header.getUint32(16) !== metadata.imageWidth || header.getUint32(20) !== metadata.imageHeight) {
    throw new Error('PNG dimensions do not match image metadata')
  }
}

async function normalizeStoredImageRecord(value: unknown): Promise<StoredImageRecord> {
  if (!value || typeof value !== 'object') throw new Error('Invalid stored image record')
  const record = value as StoredImageRecord
  if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 256 ||
    !Number.isFinite(record.updatedAt) || record.updatedAt <= 0 || !(record.imageBlob instanceof Blob)) {
    throw new Error('Invalid stored image record')
  }
  validateMetadata(record.metadata)
  await validatePng(record.imageBlob, record.metadata)
  return {
    id: record.id,
    updatedAt: record.updatedAt,
    imageBlob: record.imageBlob,
    metadata: record.metadata,
    csv: imageRecordCsv(record.metadata.measurements, record.metadata.calibration, record.metadata.imageName, {
      x: record.metadata.imageWidth,
      y: record.metadata.imageHeight,
    }),
  }
}

async function normalizeStoredSet(value: unknown): Promise<StoredMeasurementSet> {
  if (!value || typeof value !== 'object') throw new Error('Invalid stored set')
  const record = value as StoredMeasurementSet
  if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 256 ||
    typeof record.name !== 'string' || record.name.length > 1024 || !units.includes(record.unit) ||
    !Number.isFinite(record.updatedAt) || record.updatedAt <= 0 ||
    !Array.isArray(record.imageRecordIdsList) || !Array.isArray(record.images) ||
    record.images.length === 0 || record.images.length > 100 || record.imageRecordIdsList.length !== record.images.length) {
    throw new Error('Invalid stored set')
  }
  const images: StoredImageRecord[] = []
  let totalImageBytes = 0
  for (const [index, value] of record.images.entries()) {
    const image = await normalizeStoredImageRecord(value)
    if (record.imageRecordIdsList[index] !== image.id || !image.metadata.calibration) throw new Error('Invalid stored measurement-set image')
    totalImageBytes += image.imageBlob.size
    if (totalImageBytes > MAX_PROJECT_BYTES) throw new Error('Stored set exceeds the size limit')
    images.push(image)
  }
  const attachments = normalizeAttachments(record.attachments === undefined ? [] : record.attachments)
  if (projectBinaryBytes(images, attachments) > MAX_PROJECT_BYTES) throw new Error('Stored set exceeds the size limit')
  return { ...record, images, attachments }
}

export function validAttachmentName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 255 &&
    name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name)
}

function normalizeAttachments(value: unknown): SetAttachment[] {
  if (!Array.isArray(value) || value.length > MAX_SET_ATTACHMENTS) throw new Error('Invalid set attachments')
  const ids = new Set<string>()
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid set attachment')
    const attachment = entry as SetAttachment
    if (typeof attachment.id !== 'string' || !attachment.id || attachment.id.length > 256 || ids.has(attachment.id) ||
      !validAttachmentName(attachment.name) || typeof attachment.type !== 'string' || attachment.type.length > 255 ||
      /[^\x20-\x7e]/.test(attachment.type) || !(attachment.blob instanceof Blob) || attachment.blob.size > MAX_PROJECT_BYTES) {
      throw new Error('Invalid set attachment')
    }
    ids.add(attachment.id)
    return { id: attachment.id, name: attachment.name, type: attachment.type, blob: attachment.blob }
  })
}

export async function exportProjectBundle(records: StoredImageRecord[], set?: StoredMeasurementSet): Promise<Blob> {
  if (!records.length || records.length > 100) throw new Error('A project must contain 1 to 100 images')
  const attachments = normalizeAttachments(set?.attachments ?? [])
  if (projectBinaryBytes(records, attachments) > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 128 MiB limit')
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  const items = records.map((record, index) => ({ path: `items/item_${String(index + 1).padStart(3, '0')}`, id: record.id }))
  const attachmentEntries = attachments.map((attachment, index) => ({
    path: `attachments/${String(index + 1).padStart(3, '0')}-${attachment.name}`,
    name: attachment.name, type: attachment.type,
  }))
  zip.file('project_manifest.json', JSON.stringify({
    format: 'mycrometer', version: attachments.length ? 2 : 1, kind: set ? 'set' : 'image',
    name: set?.name ?? records[0].metadata.imageName,
    unit: set?.unit ?? null, items, ...(attachments.length ? { attachments: attachmentEntries } : {}),
  }, null, 2))
  for (const [index, record] of records.entries()) {
    validateMetadata(record.metadata)
    await validatePng(record.imageBlob, record.metadata)
    const path = items[index].path
    zip.file(`${path}/metadata.json`, JSON.stringify(record.metadata, null, 2))
    zip.file(`${path}/measurements.csv`, record.csv)
    zip.file(`${path}/image.png`, await record.imageBlob.arrayBuffer())
    if (record.metadata.summaryOutline) {
      const points = outlineThumbnailPoints(record.metadata.summaryOutline)
      zip.file(`${path}/spore-outline.svg`, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><title>Spore shape</title><rect width="100" height="60" fill="#f3f5ed"/><polyline points="${points}" fill="none" stroke="#22826c" stroke-width="1.4"/></svg>`)
    }
  }
  if (set) {
    const images: MeasurementSetImage[] = records.map((record) => {
      const { calibration } = record.metadata
      if (!calibration) throw new Error('Set images require calibration')
      return { ...record.metadata, id: record.id, calibration }
    })
    zip.file('measurements.csv', measurementSetCsv(images, set.unit))
    zip.file('overview.txt', measurementSetOverview(set.name, images, set.unit))
    for (const [index, attachment] of attachments.entries()) {
      zip.file(attachmentEntries[index].path, await attachment.blob.arrayBuffer())
    }
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' })
  if (blob.size > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 128 MiB limit')
  return blob
}

export async function importProjectBundle(file: Blob): Promise<{ imageRecords: StoredImageRecord[]; set?: StoredMeasurementSet }> {
  if (file.size > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 128 MiB limit')
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(file)
  let total = 0
  for (const entry of Object.values(zip.files)) {
    const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0
    total += size
    if (size > MAX_PNG_BYTES || total > MAX_PROJECT_BYTES) throw new Error('Expanded project exceeds the size limit')
  }
  const readJson = async (path: string) => {
    const entry = zip.file(path)
    if (!entry || (entry as unknown as { _data: { uncompressedSize: number } })._data.uncompressedSize > 10 * 1024 * 1024) {
      throw new Error(`Missing or oversized metadata: ${path}`)
    }
    return JSON.parse(await entry.async('string'))
  }
  const manifest = await readJson('project_manifest.json')
  if (!manifest || manifest.format !== 'mycrometer' || ![1, 2].includes(manifest.version) ||
    !['image', 'set'].includes(manifest.kind) || typeof manifest.name !== 'string' ||
    !Array.isArray(manifest.items) || !manifest.items.length || manifest.items.length > 100 ||
    (manifest.kind === 'image' && manifest.items.length !== 1) ||
    (manifest.version === 1 && manifest.attachments !== undefined) ||
    (manifest.version === 2 && (manifest.kind !== 'set' || !Array.isArray(manifest.attachments) || manifest.attachments.length > MAX_SET_ATTACHMENTS)) ||
    (manifest.kind === 'set' && !units.includes(manifest.unit))) throw new Error('Invalid or unsupported Mycrometer project')
  const records: StoredImageRecord[] = []
  const paths = new Set<string>()
  for (const item of manifest.items) {
    if (!item || typeof item.path !== 'string' || !/^items\/item_\d{3}$/.test(item.path) || paths.has(item.path)) throw new Error('Invalid project item path')
    paths.add(item.path)
    const metadata: unknown = await readJson(`${item.path}/metadata.json`)
    validateMetadata(metadata)
    if (manifest.kind === 'set' && !metadata.calibration) throw new Error('Set images require calibration')
    const entry = zip.file(`${item.path}/image.png`)
    if (!entry) throw new Error('Project image is missing')
    const imageBlob = new Blob([await entry.async('arraybuffer')], { type: 'image/png' })
    await validatePng(imageBlob, metadata)
    records.push(createImageRecord(crypto.randomUUID(), imageBlob, metadata))
  }
  const attachments: SetAttachment[] = []
  if (manifest.version === 2) {
    for (const [index, item] of manifest.attachments.entries()) {
      if (!item || !validAttachmentName(item.name) || typeof item.type !== 'string' || item.type.length > 255 ||
        /[^\x20-\x7e]/.test(item.type) ||
        item.path !== `attachments/${String(index + 1).padStart(3, '0')}-${item.name}`) throw new Error('Invalid set attachment')
      const entry = zip.file(item.path)
      if (!entry || entry.dir) throw new Error('Set attachment is missing')
      const blob = new Blob([await entry.async('arraybuffer')], { type: item.type })
      attachments.push({ id: crypto.randomUUID(), name: item.name, type: item.type, blob })
    }
  }
  if (projectBinaryBytes(records, attachments) > MAX_PROJECT_BYTES) throw new Error('Project exceeds the 128 MiB limit')
  const set: StoredMeasurementSet | undefined = manifest.kind === 'set' ? {
    id: crypto.randomUUID(), name: manifest.name, unit: manifest.unit, updatedAt: Date.now(),
    imageRecordIdsList: records.map((record) => record.id), images: records, attachments,
  } : undefined
  return { imageRecords: records, set }
}