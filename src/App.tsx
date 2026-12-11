import { Fragment, useEffect, useMemo, useRef, useState, type ChangeEvent, type PointerEvent, type WheelEvent } from 'react'
import * as UTIF from 'utif'
import { ArrowDown, ArrowUp, Crop, Download, FolderOpen, Image as ImageIcon, Move, Plus, RotateCcw, Save, Settings2, Trash2, X } from 'lucide-react'
import { adjustImageCrop, constrainCropToBounds, cropContainsBounds, measurementCropBounds, resampleMicroscopeImage, translateCroppedMeasurements, type CropHandle, type ImageCrop } from './imageResampler'
import { createImageRecord, deleteCalibrationPreset, deleteProject, deleteProjects, exportProjectBundle, importProjectBundle, listCalibrationPresets, listProjects, MAX_PROJECT_BYTES, MAX_SET_ATTACHMENTS, projectBinaryBytes, saveCalibrationPreset, saveImageRecord, saveSet, validAttachmentName, type CalibrationPreset, type SetAttachment, type StoredImageRecord, type StoredMeasurementSet } from './projectStorage'
import { ImageProcessingPanel, ProjectLibrary, SetAttachments, SummarySettingsDialog } from './WorkspaceDialogs'
import { formatDeciles, formatMycologicalSummary, formatSummary, summarize, type SummaryMethod, type SummarySettings } from './mycologicalSummary'
import { DetectionReviewDialog, type DetectionReviewItem } from './DetectionReviewDialog'
import { confidenceRejections, detectionConfidence, limitReviewCandidates, MAX_REVIEW_MATCHES, setDimensionProfile } from './detectionConfidence'
import { currentMobileDetectionStage, nextMobileDetectionStage, type MobileDetectionProgress } from './mobileDetection'
import { createDetectionPreview, detectCircularImage, detectClickedObject, loadOpenCv, type DetectionPreview, type DetectionRegion, type NoiseFilter } from './objectDetection'
import { extractReferenceFeatures, learnedReferenceBoxes, LEARNED_REFERENCE_MINIMUM, learnReferenceFeatures, type ReferenceFeatures } from './referenceFeatures'
import { buildShapeTemplate, normalizedShapeProfile, outlineThumbnailPoints } from './outlineShape'
import { buildAcceptedOutline, cacheOutline, measurementOutlineKey, outlineCacheKey } from './summaryOutline'
import { boxIntersectionOverUnion, DEFAULT_MATCHING_SETTINGS, overlapsReviewedRejection, type MatchingSettings, type ReviewedRejection, type SporeMatchResult } from './sporeMatching'
import matchingWorkerUrl from './sporeMatching.worker.ts?worker&url'
import openCvUrl from '../vendor/opencv.js?url'
import { boxContainsPoint, boxCorners, boxHandles, constrainBoxToImage, longAxisFirst, normalizeOrientedBox, resizeOrientedBox, rotateOrientedBox, type BoxHandle, type OrientedBox } from './boxGeometry'
import { detectionsToMeasurements, imageRecordCsv, MAX_IMAGE_RECORD_CSV_BYTES, MAX_IMAGE_RECORD_IMAGE_PIXELS, MAX_IMAGE_RECORD_MEASUREMENTS, measurementSetBoxes, measurementSetCsv, parseImageRecordCsv, rawMeasurementsCsv, sortMeasurementsByMean, units, type Calibration, type ImageMeasurementData, type Measurement, type MeasurementMeanSortKey, type MeasurementSetImage, type Point, type Unit } from './measurementCsv'
import { readAutoCalibrationPreset, saveAutoCalibrationPreset, type AutoCalibrationPreset } from './calibrationPreferences'

type BoxRectangle = OrientedBox
type BoxEditorState = { objectId: string; measurementId: number | null; rect: BoxRectangle; nearby?: boolean }
type SporeReferenceState = {
  rect: BoxRectangle
  source: 'manual' | 'learned'
  features: ReferenceFeatures | null
  matches: SporeMatchResult | null
  sampleRects?: BoxRectangle[]
  knownRects?: BoxRectangle[]
}
type EditorTransform = { anchorX: number; anchorY: number; rotation: number; cropX: number; cropY: number; scale: number; offsetX: number; offsetY: number }
type EditorViewState = Pick<EditorTransform, 'scale' | 'offsetX' | 'offsetY'>
type EditorDrag = { handle: BoxHandle; rect: BoxRectangle; start: Point; offset: Point }
type CalibrationDraft = { start: Point; end: Point }
type Tool = 'measure' | 'calibrate' | 'select' | 'pan'
type MobilePanel = 'scale' | 'detection' | 'measurements' | 'results' | 'crop'
type Language = string
type LocaleData = {
  languageName: string
  messages: Record<string, string>
  statuses: Record<string, string>
  statusTemplates: Record<string, string>
}

const localeModules = import.meta.glob<LocaleData>('./locales/*.json', { eager: true, import: 'default' })
const locales = Object.fromEntries(Object.entries(localeModules).map(([path, locale]) => [
  path.replace(/^.*\/([^/]+)\.json$/, '$1'),
  locale,
])) as Record<Language, LocaleData>

function formatMessage(template: string, values: Record<string, string | number> = {}) {
  return template.replace(/\{([^}]+)\}/g, (_, key: string) => String(values[key] ?? ''))
}

function SummaryText({ text }: { text: string }) {
  return text.split(/(?<=[,;])\s+|\s+(?=×)/).map((part, index) => (
    <Fragment key={index}>{index > 0 && ' '}<span className="summary-part">{part}</span></Fragment>
  ))
}

function translateStatus(status: string, locale: LocaleData) {
  const exactTranslation = locale.statuses[status] ?? locales.en.statuses[status]
  if (exactTranslation) return exactTranslation

  const render = (key: string, values: Record<string, string | number>) => formatMessage(
    locale.statusTemplates[key] ?? locales.en.statusTemplates[key] ?? status,
    values,
  )
  const restored = status.match(/^Restored (\d+) measurements( · calibration required)?$/)
  if (restored) return render('restored', {
    count: restored[1],
    calibrationMessage: restored[2] ? locale.statusTemplates.calibrationRequired ?? '' : '',
  })
  const scaleSet = status.match(/^Scale set · (.+) per (.+)$/)
  if (scaleSet) return render('scaleSet', { unit: scaleSet[1], length: scaleSet[2] })
  const presetApplied = status.match(/^Calibration applied · (.*)$/)
  if (presetApplied) return render('presetApplied', { name: presetApplied[1] })
  const presetSaved = status.match(/^Calibration preset saved · (.*)$/)
  if (presetSaved) return render('presetSaved', { name: presetSaved[1] })
  const savedSet = status.match(/^(.*) saved to measurement set$/)
  if (savedSet) return render('savedSet', { imageName: savedSet[1] })
  const acceptedBox = status.match(/^Box accepted · (.*)$/)
  if (acceptedBox) return render('boxAccepted', { dimensions: acceptedBox[1] })
  const matchesFound = status.match(/^Found (\d+) matching spores$/)
  if (matchesFound) return render('matchesFound', { count: matchesFound[1] })
  const recoveriesFound = status.match(/^Found (\d+) matches · (\d+) tentative recoveries$/)
  if (recoveriesFound) return render('recoveriesFound', { count: recoveriesFound[1], tentative: recoveriesFound[2] })
  const pendingImageRecord = status.match(/^Image record read · open (.*) to restore (\d+) measurements$/)
  if (pendingImageRecord) return render('pendingImageRecord', { imageName: pendingImageRecord[1], count: pendingImageRecord[2] })
  const imageMismatch = status.match(/^Image is (.*) px, image record expects (.*) px · open (.*)$/)
  if (imageMismatch) return render('imageMismatch', { actual: imageMismatch[1], expected: imageMismatch[2], imageName: imageMismatch[3] })
  const invalidCsvValue = status.match(/^Invalid (.+) in CSV row (\d+)$/)
  if (invalidCsvValue) return render('invalidCsvValue', { field: invalidCsvValue[1], row: invalidCsvValue[2] })
  const unsupportedCsvUnit = status.match(/^Unsupported unit "(.+)" in CSV$/)
  if (unsupportedCsvUnit) return render('unsupportedCsvUnit', { unit: unsupportedCsvUnit[1] })
  const unknownCsvType = status.match(/^Unknown measurement type in CSV row (\d+)$/)
  if (unknownCsvType) return render('unknownCsvType', { row: unknownCsvType[1] })
  const invalidCsvBox = status.match(/^Invalid box size in CSV row (\d+)$/)
  if (invalidCsvBox) return render('invalidCsvBox', { row: invalidCsvBox[1] })
  return status
}
const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024

async function setConfidenceShapeProfiles(
  records: readonly StoredImageRecord[],
  currentImageId: string,
  settings: MatchingSettings,
  isCurrent: () => boolean,
) {
  const sources = records.filter((record) => record.id !== currentImageId).map((record) => {
    const boxes = record.metadata.measurements.flatMap((measurement) => measurement.kind === 'box' ? [measurement.rect] : [])
    return { record, boxes: boxes.length ? learnedReferenceBoxes(boxes).sampleRects : [] }
  }).filter((source) => source.boxes.length)
  const selected: { record: StoredImageRecord; rect: BoxRectangle }[] = []
  for (let index = 0; selected.length < 12 && sources.some((source) => index < source.boxes.length); index += 1) {
    for (const source of sources) {
      if (source.boxes[index]) selected.push({ record: source.record, rect: source.boxes[index] })
      if (selected.length === 12) break
    }
  }
  const profiles: number[][] = []
  for (const source of sources) {
    const boxes = selected.filter((item) => item.record.id === source.record.id)
    if (!boxes.length || !isCurrent()) continue
    const url = URL.createObjectURL(source.record.imageBlob)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      for (const { rect } of boxes) {
        if (!isCurrent()) break
        const features = await extractReferenceFeatures(image, rect, settings.smoothing, settings.sensitivity)
        const profile = normalizedShapeProfile(features.outline)
        if (profile) profiles.push(profile)
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
      }
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  return profiles
}

async function imageFileToUrl(file: File) {
  if (file.size > MAX_IMAGE_FILE_BYTES) throw new Error('Image file exceeds the 100 MiB limit')
  if (!/\.tiff?$/i.test(file.name) && file.type !== 'image/tiff') return URL.createObjectURL(file)
  const buffer = await file.arrayBuffer()
  const pages = UTIF.decode(buffer)
  const page = pages[0]
  if (!page) throw new Error('No TIFF image page found')
  if (!Number.isInteger(page.width) || !Number.isInteger(page.height) || page.width <= 0 || page.height <= 0 || page.width * page.height > MAX_IMAGE_RECORD_IMAGE_PIXELS) {
    throw new Error('Image dimensions are invalid or exceed 40 megapixels')
  }
  UTIF.decodeImage(buffer, page)
  const pixels = UTIF.toRGBA8(page)
  const canvas = document.createElement('canvas')
  canvas.width = page.width
  canvas.height = page.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas is unavailable')
  context.putImageData(new ImageData(new Uint8ClampedArray(pixels), page.width, page.height), 0, 0)
  const png = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('TIFF conversion failed')), 'image/png')
  })
  return URL.createObjectURL(png)
}

async function downloadCsv(csv: string, fileName: string) {
  const blob = new Blob([csv], { type: 'text/csv' })
  const saveWindow = window as Window & {
    showSaveFilePicker?: (options: {
      id: string
      suggestedName: string
      types: { description: string; accept: Record<string, string[]> }[]
    }) => Promise<{
      createWritable: () => Promise<{
        write: (data: Blob) => Promise<void>
        close: () => Promise<void>
      }>
    }>
  }
  if (saveWindow.showSaveFilePicker) {
    try {
      const handle = await saveWindow.showSaveFilePicker({
        id: 'mycrometer-csv',
        suggestedName: fileName,
        types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }],
      })
      const writable = await handle.createWritable()
      await writable.write(blob)
      await writable.close()
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      throw error
    }
    return
  }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = fileName
  link.click()
  URL.revokeObjectURL(link.href)
}

function distance(a: Point, b: Point) {
  return Math.hypot(b.x - a.x, b.y - a.y)
}

function regionBetween(start: Point, end: Point): DetectionRegion {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function clampZoom(value: number) {
  return clamp(value, 0.25, 20)
}

const micrometresPerUnit: Record<Unit, number> = { 'µm': 1, mm: 1000, nm: 0.001 }

function formatDetectionDimension(value: number) {
  return String(Math.ceil(value))
}

function detectionAreaDefaults(calibration: Calibration, imageWidth: number) {
  const pixelsPerMicrometre = calibration.pixelsPerUnit / micrometresPerUnit[calibration.unit]
  const tenthImageWidthMicrometres = imageWidth * 0.1 / pixelsPerMicrometre
  const unit: Unit = tenthImageWidthMicrometres < 1 ? 'nm' : tenthImageWidthMicrometres >= 1000 ? 'mm' : 'µm'
  const pixelsPerUnit = calibration.pixelsPerUnit * micrometresPerUnit[unit] / micrometresPerUnit[calibration.unit]
  const minimumSidePixels = Math.sqrt(50)
  const maximumSidePixels = Math.max(imageWidth * 0.1, minimumSidePixels * 2)
  const minimumSide = minimumSidePixels / pixelsPerUnit
  const maximumSide = maximumSidePixels / pixelsPerUnit
  return {
    unit,
    minimumWidth: formatDetectionDimension(minimumSide),
    minimumHeight: formatDetectionDimension(minimumSide),
    maximumWidth: formatDetectionDimension(maximumSide),
    maximumHeight: formatDetectionDimension(maximumSide),
  }
}

function boxFromRegion(region: DetectionRegion): BoxRectangle {
  return longAxisFirst({
    centerX: region.x + region.width / 2,
    centerY: region.y + region.height / 2,
    width: region.width,
    height: region.height,
    angle: 0,
  })
}

function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const importInputRef = useRef<HTMLInputElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  const calibrationLengthInputRef = useRef<HTMLInputElement>(null)
  const scaleToggleRef = useRef<HTMLButtonElement>(null)
  const measurementGestureRef = useRef<{ pointerId: number; start: Point; moved: boolean } | null>(null)
  const calibrationHandleRef = useRef<{ pointerId: number; key: 'start' | 'end' } | null>(null)
  const touchPointersRef = useRef(new Map<number, Point>())
  const pinchRef = useRef<{ distance: number; mid: Point; zoom: number; pan: Point } | null>(null)
  const calibrationTapRef = useRef<{ pointerId: number; start: Point; point: Point; key?: 'start' | 'end' } | null>(null)
  const detectionEpochRef = useRef(0)
  const pointDetectionRef = useRef(false)
  const lastDetectionPointRef = useRef<Point | null>(null)
  const previewButtonRef = useRef<HTMLButtonElement>(null)
  const imageLoadEpochRef = useRef(0)
  const pendingAutoCropRef = useRef<{ crop: ImageCrop; epoch: number } | null>(null)
  const autoCircularCropAppliedRef = useRef(false)
  const [imageBlob, setImageBlob] = useState<Blob | null>(null)
  const [savedImageRecords, setSavedImageRecords] = useState<StoredImageRecord[]>([])
  const [savedSets, setSavedSets] = useState<StoredMeasurementSet[]>([])
  const [savedCalibrationPresets, setSavedCalibrationPresets] = useState<CalibrationPreset[]>([])
  const [autoCalibrationPreset, setAutoCalibrationPreset] = useState<AutoCalibrationPreset | null>(() => readAutoCalibrationPreset())
  const [autoCalibrationActive, setAutoCalibrationActive] = useState(false)
  const [selectedCalibrationPresetId, setSelectedCalibrationPresetId] = useState('')
  const [calibrationPresetName, setCalibrationPresetName] = useState('')
  const [calibrationPresetBusy, setCalibrationPresetBusy] = useState(false)
  const [calibrationPresetError, setCalibrationPresetError] = useState('')
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [mobilePanel, setMobilePanel] = useState<MobilePanel | null>(null)
  const [summarySettingsOpen, setSummarySettingsOpen] = useState(false)
  const [summarySettings, setSummarySettings] = useState<SummarySettings>(() => {
    const method = window.localStorage.getItem('mycrometer-summary-method')
    return {
      method: method === 'p05-p95' || method === 'sd1' || method === 'sd2' ? method : 'p10-p90',
      extremes: window.localStorage.getItem('mycrometer-summary-extremes') !== 'false',
      decimals: window.localStorage.getItem('mycrometer-summary-decimals') === '2' ? 2 : 1,
    }
  })
  const [processingOpen, setProcessingOpen] = useState(false)
  const [cropBusy, setCropBusy] = useState(false)
  const [crop, setCrop] = useState<ImageCrop>({ x: 0, y: 0, width: 1, height: 1 })
  const [reduction, setReduction] = useState(1)
  const [canvasSize, setCanvasSize] = useState<Point>({ x: 0, y: 0 })
  const cropDragRef = useRef<{ pointerId: number; x: number; y: number; crop: ImageCrop; handle: CropHandle | null } | null>(null)
  const [storageReady, setStorageReady] = useState(false)
  const [storageStatus, setStorageStatus] = useState('')
  const [setSnapshots, setSetSnapshots] = useState<StoredImageRecord[]>([])
  const [setAttachments, setSetAttachments] = useState<SetAttachment[]>([])
  const [attachmentError, setAttachmentError] = useState('')
  const [attachmentQuotaWarning, setAttachmentQuotaWarning] = useState('')
  const [setSaveError, setSetSaveError] = useState('')
  const [storageEstimate, setStorageEstimate] = useState<StorageEstimate | null>(null)
  const [storageEstimateUnavailable, setStorageEstimateUnavailable] = useState(false)
  const [setId, setSetId] = useState<string>(() => crypto.randomUUID())
  const [setName, setSetName] = useState('')
  const [language, setLanguage] = useState<Language>(() => {
    const savedLanguage = window.localStorage.getItem('mycrometer-language')
    return savedLanguage && locales[savedLanguage] ? savedLanguage : 'en'
  })
  const [imageUrl, setImageUrl] = useState('')
  const [imageName, setImageName] = useState('')
  const [imageSize, setImageSize] = useState<Point | null>(null)
  const [tool, setTool] = useState<Tool>('measure')
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const [calibration, setCalibration] = useState<Calibration | null>(null)
  const [desktopPanel, setDesktopPanel] = useState<'scale' | 'results' | null>(null)
  const [pendingImport, setPendingImport] = useState<ImageMeasurementData | null>(null)
  const [calibrationDraft, setCalibrationDraft] = useState<CalibrationDraft | null>(null)
  const [calibrationLocked, setCalibrationLocked] = useState(false)
  const [calibrationEntering, setCalibrationEntering] = useState(false)
  const [knownLength, setKnownLength] = useState('')
  useEffect(() => {
    if (!calibrationDraft || !calibrationLocked) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!/^\d$/.test(event.key) || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
        || target instanceof HTMLElement && target.isContentEditable) return
      event.preventDefault()
      setKnownLength((current) => calibrationEntering ? `${current}${event.key}` : event.key)
      setCalibrationEntering(true)
      window.requestAnimationFrame(() => calibrationLengthInputRef.current?.focus())
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [calibrationDraft, calibrationLocked, calibrationEntering])
  const [calibrationUnit, setCalibrationUnit] = useState<Unit>('µm')
  const [measurements, setMeasurements] = useState<Measurement[]>([])
  const [measurementSortKey, setMeasurementSortKey] = useState<MeasurementMeanSortKey>('q')
  const [measurementSortClosestFirst, setMeasurementSortClosestFirst] = useState(true)
  const orderedMeasurements = useMemo(() => sortMeasurementsByMean(
    [...measurements].reverse(),
    measurementSortKey,
    measurementSortClosestFirst,
  ), [measurements, measurementSortKey, measurementSortClosestFirst])
  const measurementBounds = useMemo(() => measurementCropBounds(measurements), [measurements])
  const measurementsRef = useRef(measurements)
  measurementsRef.current = measurements
  const [imageId, setImageId] = useState('')
  const [measurementSet, setMeasurementSet] = useState<MeasurementSetImage[]>([])
  const [setUnit, setSetUnit] = useState<Unit>('µm')
  const [boxEditor, setBoxEditor] = useState<BoxEditorState | null>(null)
  const [detectionReview, setDetectionReview] = useState<DetectionReviewItem[] | null>(null)
  const [detectionReviewError, setDetectionReviewError] = useState<string | null>(null)
  const [editingReviewId, setEditingReviewId] = useState<string | null>(null)
  const [reviewRejections, setReviewRejections] = useState<ReviewedRejection[]>([])
  const reviewRejectionsRef = useRef<ReviewedRejection[]>([])
  const [rejectingDetection, setRejectingDetection] = useState(false)
  const [rejectionReset, setRejectionReset] = useState(0)
  const [detectionUnit, setDetectionUnit] = useState<Unit>('µm')
  const [minimumWidth, setMinimumWidth] = useState('3')
  const [minimumHeight, setMinimumHeight] = useState('3')
  const [maximumWidth, setMaximumWidth] = useState('50')
  const [maximumHeight, setMaximumHeight] = useState('50')
  const [detectionSensitivity, setDetectionSensitivity] = useState(8)
  const [closingStrength, setClosingStrength] = useState(1)
  const [expertMode, setExpertMode] = useState(false)
  const [noiseFilter, setNoiseFilter] = useState<NoiseFilter>('gaussian')
  const [recoverNearby, setRecoverNearby] = useState(true)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [selectingReference, setSelectingReference] = useState(false)
  const [sporeReference, setSporeReference] = useState<SporeReferenceState | null>(null)
  const [summaryOutline, setSummaryOutline] = useState<{ imageUrl: string; imageId: string; measurementKey: string; points: Point[] } | null>(null)
  const [summaryOutlineStatus, setSummaryOutlineStatus] = useState<{ key: string; state: 'updating' | 'unavailable' | 'error' } | null>(null)
  const summaryOutlineCacheRef = useRef<{ image: HTMLImageElement; values: Map<string, Point[]> } | null>(null)
  const [matchingSettings, setMatchingSettings] = useState<MatchingSettings>(DEFAULT_MATCHING_SETTINGS)
  const [matchingBusy, setMatchingBusy] = useState(false)
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 560px)').matches)
  const [mobileDetectionProgress, setMobileDetectionProgress] = useState<MobileDetectionProgress | null>(null)
  const [mobileDetectionResultsOpen, setMobileDetectionResultsOpen] = useState(false)
  useEffect(() => {
    const media = window.matchMedia('(max-width: 560px)')
    const update = () => setIsMobile(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [])
  const [showRejectedOutlines, setShowRejectedOutlines] = useState(false)
  const [includeTentativeMeasurements, setIncludeTentativeMeasurements] = useState(false)
  const [recordingDetections, setRecordingDetections] = useState(false)
  const referenceTokenRef = useRef(0)
  const matchingWorkerRef = useRef<Worker | null>(null)
  const matchingWorkerRejectRef = useRef<((error: Error) => void) | null>(null)
  const [manualStart, setManualStart] = useState<Point | null>(null)
  const [manualDraft, setManualDraft] = useState<DetectionRegion | null>(null)
  const [dragOrigin, setDragOrigin] = useState<Point | null>(null)
  const [status, setStatus] = useState('Open an image to begin')
  const [detectionNotice, setDetectionNotice] = useState<{ imageUrl: string } | null>(null)
  const locale = locales[language] ?? locales.en
  const t = (key: string, values: Record<string, string | number> = {}) => formatMessage(
    locale.messages[key] ?? locales.en.messages[key] ?? key,
    values,
  )
  const referenceRect = sporeReference?.rect
  const outlineMeasurementKey = useMemo(() => measurementOutlineKey(measurements), [measurements])
  const outlineJobKey = JSON.stringify([imageUrl, imageId, outlineMeasurementKey, matchingSettings.smoothing, matchingSettings.sensitivity])
  const outlineJobKeyRef = useRef(outlineJobKey)
  outlineJobKeyRef.current = outlineJobKey
  const currentSummaryOutline = summaryOutline?.imageUrl === imageUrl && summaryOutline.imageId === imageId &&
    summaryOutline.measurementKey === outlineMeasurementKey
    ? summaryOutline.points : undefined
  const currentOutlineStatus = summaryOutlineStatus?.key === outlineJobKey ? summaryOutlineStatus.state : undefined
  const summaryOutlinePending = outlineMeasurementKey !== '[]' && !currentSummaryOutline &&
    currentOutlineStatus !== 'unavailable' && currentOutlineStatus !== 'error'
  const referenceSamples = sporeReference?.sampleRects
  const knownReferenceRects = sporeReference?.knownRects
  const matchingDiagnostics = sporeReference?.matches?.diagnostics
  const mobileDetectionStage = currentMobileDetectionStage(mobileDetectionProgress, {
    imageUrl, imageId, measurements, rejections: reviewRejections, settings: matchingSettings, setSnapshots,
  })
  const tentativeMatchCount = sporeReference?.matches?.matches.filter((match) => match.recovery).length ?? 0
  const directSplitMatchCount = (sporeReference?.matches?.matches.length ?? 0) - tentativeMatchCount
  const exportableDetections: DetectionReviewItem[] = sporeReference?.matches
    ? [
        ...(sporeReference.source !== 'learned' ? [{ ...sporeReference.rect, id: 'reference-spore' }] : []),
        ...sporeReference.matches.matches.filter((match) => includeTentativeMeasurements || !match.recovery),
      ]
    : []
  const confidenceSetProfile = useMemo(() => setDimensionProfile(
    measurementSetBoxes(measurementSet.filter((entry) => entry.id !== imageId), setUnit),
  ), [measurementSet, imageId, setUnit])
  const scoredReview = useMemo(() => {
    if (!detectionReview) return detectionReview
    const reference = sporeReference?.features
    let scored = detectionReview
    if (reference && calibration) {
      const pixelsPerUnit = calibration.pixelsPerUnit * micrometresPerUnit[setUnit] / micrometresPerUnit[calibration.unit]
      const negatives = confidenceRejections(reviewRejections)
      scored = detectionReview.map((detection) => detection.confidenceCandidate
        ? { ...detection, confidence: detectionConfidence(detection.confidenceCandidate, reference, negatives, confidenceSetProfile, pixelsPerUnit) }
        : detection)
    }
    return limitReviewCandidates(scored)
  }, [detectionReview, sporeReference?.features, calibration, setUnit, reviewRejections, confidenceSetProfile])
  const hasMoreReviewCandidates = (detectionReview?.filter((detection) => detection.id !== 'reference-spore').length ?? 0) > MAX_REVIEW_MATCHES
  useEffect(() => {
    const image = imageRef.current
    if (!image || !imageUrl || !imageId) {
      summaryOutlineCacheRef.current = null
      setSummaryOutlineStatus(null)
      return
    }
    const imageChanged = summaryOutlineCacheRef.current?.image !== image
    if (imageChanged) summaryOutlineCacheRef.current = { image, values: new Map() }
    const cache = summaryOutlineCacheRef.current!.values
    if (imageChanged && currentSummaryOutline) {
      setSummaryOutlineStatus(null)
      return
    }
    const boxes = measurements.flatMap((measurement) => measurement.kind === 'box' ? [measurement.rect] : [])
    if (!boxes.length) {
      if (!imageChanged) setSummaryOutline(null)
      setSummaryOutlineStatus(null)
      return
    }
    let active = true
    const isCurrent = () => active && imageRef.current === image && outlineJobKeyRef.current === outlineJobKey
    setSummaryOutline(null)
    setSummaryOutlineStatus({ key: outlineJobKey, state: 'updating' })
    void buildAcceptedOutline(image, boxes, matchingSettings.smoothing, matchingSettings.sensitivity, cache, isCurrent)
      .then((points) => {
        if (!isCurrent() || points === undefined) return
        if (points) {
          setSummaryOutline({ imageUrl, imageId, measurementKey: outlineMeasurementKey, points })
          setSummaryOutlineStatus(null)
        } else {
          setSummaryOutlineStatus({ key: outlineJobKey, state: 'unavailable' })
        }
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return
        console.error('Could not update spore shape', error)
        setSummaryOutlineStatus({ key: outlineJobKey, state: 'error' })
      })
    return () => { active = false }
  }, [imageUrl, imageId, outlineMeasurementKey, matchingSettings.smoothing, matchingSettings.sensitivity])
  useEffect(() => {
    const image = imageRef.current
    if (!referenceRect || !image) {
      setMatchingBusy(false)
      return
    }
    const token = ++referenceTokenRef.current
    const isCurrent = () => referenceTokenRef.current === token && imageRef.current === image
    const mobileMode = isMobile ? mobileDetectionStage === 'multi' ? 'multi' : 'default' : null
    const detectionInputs = { imageUrl, imageId, measurements, rejections: reviewRejections, settings: matchingSettings, setSnapshots }
    setMatchingBusy(true)
    setSporeReference((current) => current ? { ...current, features: null, matches: null } : null)
    const timer = window.setTimeout(() => {
      void (async () => {
        const sampleRects = referenceSamples ?? [referenceRect]
        const samples = await Promise.all(sampleRects.map((rect) =>
          extractReferenceFeatures(image, rect, matchingSettings.smoothing, matchingSettings.sensitivity)))
        if (!isCurrent()) return
        if (summaryOutlineCacheRef.current?.image === image) {
          samples.forEach((sample, index) => cacheOutline(summaryOutlineCacheRef.current!.values,
            outlineCacheKey(sampleRects[index], matchingSettings.smoothing, matchingSettings.sensitivity), sample.outline))
        }
        const features = referenceSamples ? learnReferenceFeatures(samples) : samples[0]
        if (measurementOutlineKey(measurementsRef.current) === '[]') {
          const template = buildShapeTemplate(features.sampleOutlines ?? [features.outline])
          if (template) setSummaryOutline({ imageUrl, imageId, measurementKey: '[]', points: template.points })
        }
        const confidenceShapeProfiles = await setConfidenceShapeProfiles(setSnapshots, imageId, matchingSettings, isCurrent)
        if (!isCurrent()) return
        setSporeReference((current) => current ? { ...current, features, matches: null } : null)
        setStatus('Searching the image for matching spores…')
        const bitmap = await createImageBitmap(image)
        if (!isCurrent()) {
          bitmap.close()
          return
        }
        const matches = await new Promise<SporeMatchResult>((resolve, reject) => {
          let worker: Worker
          try {
            worker = new Worker(`${import.meta.env.BASE_URL}opencv-worker.js`)
          } catch (error) {
            bitmap.close()
            reject(error)
            return
          }
          matchingWorkerRef.current = worker
          matchingWorkerRejectRef.current = reject
          const finish = () => {
            if (matchingWorkerRef.current === worker) {
              matchingWorkerRef.current = null
              matchingWorkerRejectRef.current = null
            }
            worker.terminate()
          }
          worker.onmessage = (event: MessageEvent<{ result?: SporeMatchResult; error?: string }>) => {
            finish()
            if (event.data.error) reject(new Error(event.data.error))
            else if (event.data.result) resolve(event.data.result)
            else reject(new Error('Detection failed'))
          }
          worker.onerror = (event) => {
            finish()
            reject(new Error(event.message || 'Detection worker failed'))
          }
          worker.onmessageerror = () => {
            finish()
            reject(new Error('Detection worker returned unreadable data'))
          }
          try {
            worker.postMessage({
              openCvUrl: new URL(openCvUrl, window.location.href).href,
              entryUrl: new URL(matchingWorkerUrl, window.location.href).href,
              request: {
                image: bitmap,
                reference: features,
                referenceBox: referenceRect,
                referenceBoxes: knownReferenceRects,
                tuning: mobileMode ? { ...matchingSettings, multiPipeline: mobileMode === 'multi' } : matchingSettings,
                rejections: reviewRejectionsRef.current,
                confidenceShapeProfiles,
              },
            }, [bitmap])
          } catch (error) {
            finish()
            bitmap.close()
            reject(error)
          }
        })
        if (!isCurrent()) return
        const cv = await loadOpenCv()
        if (!isCurrent()) return
        matches.matches = matches.matches.filter((match) => !overlapsReviewedRejection(cv, match, reviewRejectionsRef.current))
        setSporeReference((current) => current ? { ...current, features, matches } : null)
        const tentative = matches.matches.filter((match) => match.recovery).length
        const knownBoxes = mobileMode ? detectionInputs.measurements.flatMap((measurement) => measurement.kind === 'box' ? [measurement.rect] : []) : []
        const hasNewCandidates = !mobileMode || matches.matches.some((match) => !knownBoxes.some((box) => boxIntersectionOverUnion(cv, match, box) >= 0.5))
        if (mobileMode) {
          setMobileDetectionProgress({ ...detectionInputs, stage: nextMobileDetectionStage(mobileMode, hasNewCandidates) })
          setMobileDetectionResultsOpen(true)
        }
        setStatus(mobileMode && !hasNewCandidates
          ? mobileMode === 'default' ? 'No new spores found · the next search uses slower multi-pipeline matching' : 'No new spores found with either detector · change measurements or rejections to search again'
          : tentative ? `Found ${matches.matches.length - tentative} matches · ${tentative} tentative recoveries` : `Found ${matches.matches.length} matching spores`)
      })().catch((error: unknown) => {
        if (isCurrent()) {
          console.error('Reference analysis failed', error)
          setStatus('Reference analysis failed · select the reference again')
        }
      }).finally(() => {
        if (isCurrent()) setMatchingBusy(false)
      })
    }, 250)
    return () => {
      window.clearTimeout(timer)
      if (referenceTokenRef.current === token) referenceTokenRef.current += 1
      matchingWorkerRef.current?.terminate()
      matchingWorkerRef.current = null
      matchingWorkerRejectRef.current?.(new Error('Detection cancelled'))
      matchingWorkerRejectRef.current = null
    }
  }, [referenceRect, referenceSamples, knownReferenceRects, matchingSettings, imageUrl, imageId, setSnapshots, rejectionReset])
  const interactionRef = useRef({ tool, calibration })
  interactionRef.current = { tool, calibration }
  const detectionPixelsPerUnit = calibration
    ? calibration.pixelsPerUnit * micrometresPerUnit[detectionUnit] / micrometresPerUnit[calibration.unit]
    : 0
  const minimumWidthValue = Number(minimumWidth)
  const minimumHeightValue = Number(minimumHeight)
  const maximumWidthValue = Number(maximumWidth)
  const maximumHeightValue = Number(maximumHeight)
  const minimumObjectArea = Math.max(50, minimumWidthValue * minimumHeightValue * detectionPixelsPerUnit ** 2)
  const maximumObjectArea = maximumWidthValue * maximumHeightValue * detectionPixelsPerUnit ** 2
  const detectionLimitsValid = [minimumWidth, minimumHeight, maximumWidth, maximumHeight].every((value) => value.trim() !== '') &&
    [minimumWidthValue, minimumHeightValue, maximumWidthValue, maximumHeightValue, minimumObjectArea, maximumObjectArea].every(Number.isFinite) &&
    minimumWidthValue > 0 && minimumHeightValue > 0 && maximumWidthValue > 0 && maximumHeightValue > 0 &&
    maximumObjectArea >= minimumObjectArea

  const applyDetectionAreaDefaults = (nextCalibration: Calibration, imageWidth: number) => {
    const defaults = detectionAreaDefaults(nextCalibration, imageWidth)
    setDetectionUnit(defaults.unit)
    setMinimumWidth(defaults.minimumWidth)
    setMinimumHeight(defaults.minimumHeight)
    setMaximumWidth(defaults.maximumWidth)
    setMaximumHeight(defaults.maximumHeight)
  }

  const changeDetectionUnit = (nextUnit: Unit) => {
    const convert = (value: string) => value.trim() === ''
      ? value
      : formatDetectionDimension(Number(value) * micrometresPerUnit[detectionUnit] / micrometresPerUnit[nextUnit])
    setMinimumWidth(convert(minimumWidth))
    setMinimumHeight(convert(minimumHeight))
    setMaximumWidth(convert(maximumWidth))
    setMaximumHeight(convert(maximumHeight))
    setDetectionUnit(nextUnit)
  }

  useEffect(() => {
    window.localStorage.setItem('mycrometer-language', language)
    document.documentElement.lang = language
  }, [language])

  useEffect(() => {
    saveAutoCalibrationPreset(autoCalibrationPreset)
  }, [autoCalibrationPreset])

  useEffect(() => {
    window.localStorage.setItem('mycrometer-summary-method', summarySettings.method)
    window.localStorage.setItem('mycrometer-summary-extremes', String(summarySettings.extremes))
    window.localStorage.setItem('mycrometer-summary-decimals', String(summarySettings.decimals))
  }, [summarySettings])

  useEffect(() => {
    const storage = navigator.storage
    if (storage?.persist) void storage.persist().catch(() => false)
    void listProjects().then((projects) => {
      setSavedImageRecords(projects.imageRecords)
      setSavedSets(projects.sets)
    }).catch(() => setStorageStatus('Local storage unavailable')).finally(() => setStorageReady(true))
    void listCalibrationPresets().then(setSavedCalibrationPresets)
      .catch(() => setCalibrationPresetError('Could not load calibration presets'))
  }, [])

  useEffect(() => {
    if (!storageReady || !imageBlob || !imageSize || !imageId || !calibration) return
    const record = createImageRecord(imageId, imageBlob, { imageName, imageWidth: imageSize.x, imageHeight: imageSize.y, calibration, measurements, ...(currentSummaryOutline && { summaryOutline: currentSummaryOutline }) })
    setStorageStatus('Saving locally')
    void saveImageRecord(record).then(() => {
      setSavedImageRecords((current) => [record, ...current.filter((entry) => entry.id !== record.id)])
      setStorageStatus('Saved locally')
    }).catch(() => setStorageStatus('Local save failed. Export a ZIP backup.'))
  }, [storageReady, imageBlob, imageSize, imageId, imageName, calibration, measurements, currentSummaryOutline])

  useEffect(() => {
    if (!storageReady || !setSnapshots.length) return
    let active = true
    const record: StoredMeasurementSet = { id: setId, name: setName.trim() || 'Measurement set', unit: setUnit, updatedAt: Date.now(), imageRecordIdsList: setSnapshots.map((entry) => entry.id), images: setSnapshots, attachments: setAttachments }
    void saveSet(record).then(() => {
      setSavedSets((current) => [record, ...current.filter((entry) => entry.id !== record.id)])
      if (active) {
        setSetSaveError('')
        if (navigator.storage?.estimate) void navigator.storage.estimate().then((estimate) => {
          if (active) {
            setStorageEstimate(estimate)
            setStorageEstimateUnavailable(estimate.usage === undefined || estimate.quota === undefined)
          }
        }).catch(() => { if (active) setStorageEstimateUnavailable(true) })
      }
    }).catch(() => {
      if (active) {
        setSetSaveError('Could not save set locally. Export a ZIP backup.')
        setStorageStatus('Local save failed. Export a ZIP backup.')
      }
    })
    return () => { active = false }
  }, [storageReady, setSnapshots, setId, setName, setUnit, setAttachments])

  useEffect(() => {
    if (!setSnapshots.length) return
    let active = true
    if (!navigator.storage?.estimate) {
      setStorageEstimateUnavailable(true)
      return
    }
    void navigator.storage.estimate().then((estimate) => {
      if (!active) return
      setStorageEstimate(estimate)
      setStorageEstimateUnavailable(estimate.usage === undefined || estimate.quota === undefined)
    }).catch(() => {
      if (active) setStorageEstimateUnavailable(true)
    })
    return () => { active = false }
  }, [setId, setSnapshots, setAttachments])

  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl)
    }
  }, [imageUrl])

  useEffect(() => {
    if (!detectionNotice) return
    const timeout = window.setTimeout(() => setDetectionNotice(null), 4500)
    return () => window.clearTimeout(timeout)
  }, [detectionNotice])

  useEffect(() => {
    if (!pendingAutoCropRef.current || !imageSize || imageLoadEpochRef.current !== pendingAutoCropRef.current.epoch) return
    const { crop } = pendingAutoCropRef.current
    pendingAutoCropRef.current = null
    if (imageRef.current) {
      processImage(crop, 1)
    }
  }, [imageSize])

  useEffect(() => {
    const canvas = canvasRef.current
    const view = viewRef.current
    const image = imageRef.current
    if (!canvas || !view || !image || !imageSize) return

    const draw = () => {
      const bounds = view.getBoundingClientRect()
      setCanvasSize((current) => current.x === bounds.width && current.y === bounds.height ? current : { x: bounds.width, y: bounds.height })
      const dpr = window.devicePixelRatio || 1
      canvas.width = Math.max(1, Math.round(bounds.width * dpr))
      canvas.height = Math.max(1, Math.round(bounds.height * dpr))
      const context = canvas.getContext('2d')
      if (!context) return
      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      context.clearRect(0, 0, bounds.width, bounds.height)

      const fitScale = Math.min((bounds.width - 64) / imageSize.x, (bounds.height - 64) / imageSize.y)
      const scale = Math.max(0.01, fitScale * zoom)
      const width = imageSize.x * scale
      const height = imageSize.y * scale
      const left = (bounds.width - width) / 2 + pan.x
      const top = (bounds.height - height) / 2 + pan.y
      context.drawImage(image, left, top, width, height)

      const imageToCanvas = (point: Point) => ({ x: left + point.x * scale, y: top + point.y * scale })
      const drawBox = (box: BoxRectangle, color: string, lineWidth: number, dashed = false) => {
        const corners = boxCorners(box).map(imageToCanvas)
        context.beginPath()
        context.moveTo(corners[0].x, corners[0].y)
        corners.slice(1).forEach((point) => context.lineTo(point.x, point.y))
        context.closePath()
        context.strokeStyle = color
        context.lineWidth = lineWidth
        context.setLineDash(dashed ? [5, 4] : [])
        context.stroke()
        context.setLineDash([])
      }
      const drawRegion = (region: DetectionRegion, color: string) => {
        const topLeft = imageToCanvas({ x: region.x, y: region.y })
        context.strokeStyle = color
        context.lineWidth = 2
        context.setLineDash([7, 5])
        context.strokeRect(topLeft.x, topLeft.y, region.width * scale, region.height * scale)
        context.setLineDash([])
      }
      const drawLine = (start: Point, end: Point, color: string, dashed = false) => {
        const a = imageToCanvas(start)
        const b = imageToCanvas(end)
        context.beginPath()
        context.setLineDash(dashed ? [7, 5] : [])
        context.strokeStyle = color
        context.lineWidth = 2
        context.moveTo(a.x, a.y)
        context.lineTo(b.x, b.y)
        context.stroke()
        context.setLineDash([])
        for (const point of [a, b]) {
          context.beginPath()
          context.fillStyle = color
          context.arc(point.x, point.y, 4, 0, Math.PI * 2)
          context.fill()
        }
      }

      if (manualDraft) drawRegion(manualDraft, '#c54831')

      if (sporeReference) {
        const drawOutline = (points: Point[], color: string, dashed = false, lineWidth = dashed ? 1 : 2) => {
          const outline = points.map(imageToCanvas)
          if (outline.length < 3) return
          context.beginPath()
          context.moveTo(outline[0].x, outline[0].y)
          outline.slice(1).forEach((point) => context.lineTo(point.x, point.y))
          context.closePath()
          context.strokeStyle = color
          context.lineWidth = lineWidth
          context.setLineDash(dashed ? [3, 3] : [])
          context.stroke()
          context.setLineDash([])
        }
        if (showRejectedOutlines) sporeReference.matches?.rejectedOutlines.forEach((outline) => drawOutline(outline, '#dd795d', true))
        sporeReference.matches?.matches.forEach((match) => drawOutline(match.outline, match.recovery ? '#cf4791' : match.source === 'direct' ? '#2fbf71' : '#2bb3e6', !!match.recovery, 2))
        drawBox(sporeReference.rect, '#e0a800', 3)
        drawOutline(sporeReference.features?.outline ?? [], '#ffd34d')
      }

      measurements.forEach((measurement, index) => {
        let midpoint: Point
        let value: string
        if (measurement.kind === 'distance') {
          drawLine(measurement.start, measurement.end, index === measurements.length - 1 ? '#c54831' : '#d09b28')
          midpoint = imageToCanvas({
            x: (measurement.start.x + measurement.end.x) / 2,
            y: (measurement.start.y + measurement.end.y) / 2,
          })
          value = calibration ? `${formatLength(measurement.pixels / calibration.pixelsPerUnit)} ${calibration.unit}` : `${measurement.pixels.toFixed(1)} px`
        } else {
          const box = normalizeOrientedBox(measurement.rect)
          drawBox(box, '#c54831', 2)
          midpoint = imageToCanvas({ x: box.centerX, y: box.centerY })
          value = formatBoxDimensionsText(box.width, box.height, calibration ?? undefined)
        }
        context.font = '600 12px "IBM Plex Mono", monospace'
        const labelWidth = context.measureText(value).width + 12
        context.fillStyle = '#102522'
        context.fillRect(midpoint.x - labelWidth / 2, midpoint.y - 22, labelWidth, 20)
        context.fillStyle = '#f8f6e8'
        context.textAlign = 'center'
        context.fillText(value, midpoint.x, midpoint.y - 8)
      })
      if (calibrationDraft) drawLine(calibrationDraft.start, calibrationDraft.end, '#197b66', true)
    }

    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(view)
    return () => observer.disconnect()
  }, [imageSize, zoom, pan, measurements, manualDraft, calibration, calibrationDraft, tool, sporeReference, showRejectedOutlines])

  const applyImageRecord = (imageRecord: ImageMeasurementData, preserveDetectionSettings = false) => {
    detectionEpochRef.current += 1
    measurementGestureRef.current = null
    if (!preserveDetectionSettings) setAutoCalibrationActive(false)
    setCalibration(imageRecord.calibration)
    setDesktopPanel(null)
    if (imageRecord.calibration && !preserveDetectionSettings) applyDetectionAreaDefaults(imageRecord.calibration, imageRecord.imageWidth)
    setCalibrationDraft(null)
    setCalibrationLocked(false)
    setManualStart(null)
    setManualDraft(null)
    setTool(imageRecord.calibration ? 'measure' : 'calibrate')
    setMeasurements(imageRecord.measurements)
    setBoxEditor(null)
    setPendingImport(null)
    setStatus(`Restored ${imageRecord.measurements.length} measurements${imageRecord.calibration ? '' : ' · calibration required'}`)
  }

  const loadImage = (url: string, fileName: string, imageRecord?: ImageMeasurementData | null, restoredId?: string, storedBlob?: Blob, preserveDetectionSettings = false) => {
    const epoch = ++imageLoadEpochRef.current
    const image = new Image()
    image.onload = async () => {
      if (image.naturalWidth <= 0 || image.naturalHeight <= 0 || image.naturalWidth * image.naturalHeight > MAX_IMAGE_RECORD_IMAGE_PIXELS) {
        URL.revokeObjectURL(url)
        setStatus('Image dimensions are invalid or exceed 40 megapixels')
        return
      }
      let png: Blob
      try {
        png = storedBlob ?? await resampleMicroscopeImage(image, { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight })
      } catch (error) {
        URL.revokeObjectURL(url)
        setStatus(error instanceof Error ? error.message : 'PNG encoding failed')
        return
      }
      if (epoch !== imageLoadEpochRef.current) { URL.revokeObjectURL(url); return }

      let detectedCircle: { centerX: number; centerY: number; radius: number; confidence: number } | null = null
      if (!imageRecord && !autoCircularCropAppliedRef.current) {
        try {
          const circleResult = await detectCircularImage(image)
          if (epoch !== imageLoadEpochRef.current) { URL.revokeObjectURL(url); return }
          if (circleResult.found && circleResult.centerX !== undefined && circleResult.centerY !== undefined && circleResult.radius !== undefined && circleResult.confidence !== undefined && circleResult.confidence > 0.75) {
            detectedCircle = {
              centerX: circleResult.centerX,
              centerY: circleResult.centerY,
              radius: circleResult.radius,
              confidence: circleResult.confidence,
            }
          }
        } catch (error) {
          // Silently ignore detection errors - proceed without auto-crop
        }
      }

      resetAutoDetect()
      resetReviewRejections()
      measurementGestureRef.current = null
      imageRef.current = image
      autoCircularCropAppliedRef.current = false
      const nextImageId = restoredId ?? crypto.randomUUID()
      setImageSize({ x: image.naturalWidth, y: image.naturalHeight })
      setImageUrl(url)
      setSummaryOutline(imageRecord?.summaryOutline && imageRecord.imageWidth === image.naturalWidth && imageRecord.imageHeight === image.naturalHeight
        ? { imageUrl: url, imageId: nextImageId, measurementKey: measurementOutlineKey(imageRecord.measurements), points: imageRecord.summaryOutline }
        : null)
      setSummaryOutlineStatus(null)
      lastDetectionPointRef.current = null
      setPreviewOpen(false)
      setImageName(fileName)
      setImageId(nextImageId)
      setImageBlob(png)
      setProcessingOpen(false)
      setMobilePanel(null)
      setPendingImport(null)
      setMeasurements([])
      setBoxEditor(null)
      const autoPreset = !imageRecord && !preserveDetectionSettings ? autoCalibrationPreset : null
      if (!preserveDetectionSettings) setAutoCalibrationActive(!!autoPreset)
      setCalibration(autoPreset?.calibration ?? null)
      setDesktopPanel(null)
      setSelectedCalibrationPresetId(autoPreset?.id ?? '')
      setCalibrationPresetName(autoPreset?.name ?? '')
      setCalibrationDraft(null)
      setCalibrationLocked(false)
      setTool(autoPreset ? 'measure' : 'calibrate')
      setZoom(1)
      setPan({ x: 0, y: 0 })
      if (autoPreset) applyDetectionAreaDefaults(autoPreset.calibration, image.naturalWidth)

      if (detectedCircle) {
        const padding = Math.max(10, Math.round(detectedCircle.radius * 0.05))
        const x = Math.max(0, Math.round(detectedCircle.centerX - detectedCircle.radius - padding))
        const y = Math.max(0, Math.round(detectedCircle.centerY - detectedCircle.radius - padding))
        const size = Math.round(detectedCircle.radius * 2 + padding * 2)
        const width = Math.min(image.naturalWidth - x, size)
        const height = Math.min(image.naturalHeight - y, size)
        setCrop({ x, y, width, height })
        setStatus(autoPreset
          ? `Calibration applied · ${autoPreset.name}`
          : `Circular image auto-cropped (confidence: ${(detectedCircle.confidence * 100).toFixed(0)}%) · calibration required`)
        autoCircularCropAppliedRef.current = true
        pendingAutoCropRef.current = { crop: { x, y, width, height }, epoch }
      } else {
        if (!imageRecord) {
          setStatus(autoPreset
            ? `Calibration applied · ${autoPreset.name}`
            : 'Calibration required · click two points on a known scale bar')
        } else if (imageRecord.imageWidth === image.naturalWidth && imageRecord.imageHeight === image.naturalHeight) {
          applyImageRecord(imageRecord, preserveDetectionSettings)
        } else {
          setStatus(`Image is ${image.naturalWidth} × ${image.naturalHeight} px, image record expects ${imageRecord.imageWidth} × ${imageRecord.imageHeight} px · open ${imageRecord.imageName}`)
        }
      }
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      if (epoch === imageLoadEpochRef.current) setStatus('That image could not be opened')
    }
    image.src = url
  }

  const handleUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setStatus('Choose an image file')
      return
    }
    try {
      loadImage(await imageFileToUrl(file), file.name, pendingImport)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'That image could not be decoded')
    }
    event.target.value = ''
  }

  const handleImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    const projectFile = files.find((file) => /\.(zip|myproj)$/i.test(file.name))
    if (projectFile) {
      try {
        const project = await importProjectBundle(projectFile)
        for (const record of project.imageRecords) {
          const image = new Image()
          const url = URL.createObjectURL(record.imageBlob)
          try {
            image.src = url
            await image.decode()
            if (image.naturalWidth !== record.metadata.imageWidth || image.naturalHeight !== record.metadata.imageHeight) throw new Error('Project image dimensions do not match')
          } finally { URL.revokeObjectURL(url) }
        }
        for (const record of project.imageRecords) await saveImageRecord(record)
        if (project.set) { await saveSet(project.set); openStoredSet(project.set) }
        else openStoredImageRecord(project.imageRecords[0])
        const projects = await listProjects()
        setSavedImageRecords(projects.imageRecords)
        setSavedSets(projects.sets)
      } catch (error) { setStatus(error instanceof Error ? error.message : 'Project import failed') }
      return
    }
    const csvFile = files.find((file) => /\.csv$/i.test(file.name) || file.type === 'text/csv')
    if (!csvFile) {
      setStatus('Choose a Mycrometer image record CSV')
      return
    }
    if (csvFile.size > MAX_IMAGE_RECORD_CSV_BYTES) {
      setStatus('Image record CSV exceeds the 10 MiB limit')
      return
    }
    let imageRecord: ImageMeasurementData
    try {
      imageRecord = parseImageRecordCsv(await csvFile.text())
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'That CSV could not be read')
      return
    }
    const imageFiles = files.filter((file) => file !== csvFile && file.type.startsWith('image/'))
    const imageFile = imageFiles.find((file) => file.name === imageRecord.imageName) ?? (imageFiles.length === 1 ? imageFiles[0] : undefined)
    if (imageFile) {
      try {
        loadImage(await imageFileToUrl(imageFile), imageFile.name, imageRecord)
      } catch {
        setStatus('That image could not be decoded')
      }
      return
    }
    if (imageRef.current && imageName === imageRecord.imageName && imageSize?.x === imageRecord.imageWidth && imageSize?.y === imageRecord.imageHeight) {
      applyImageRecord(imageRecord)
      return
    }
    setPendingImport(imageRecord)
    setStatus(`Image record read · open ${imageRecord.imageName} to restore ${imageRecord.measurements.length} measurements`)
    // Browsers cannot open files by path, so ask the user to pick the image.
    fileInputRef.current?.click()
  }

  const unloadImage = () => {
    imageLoadEpochRef.current += 1
    resetAutoDetect()
    resetReviewRejections()
    setAutoCalibrationActive(false)
    setImageBlob(null)
    setProcessingOpen(false)
    setMobilePanel(null)
    measurementGestureRef.current = null
    imageRef.current = null
    setPendingImport(null)
    setImageUrl('')
    setSummaryOutline(null)
    setSummaryOutlineStatus(null)
    setImageName('')
    setImageId('')
    setImageSize(null)
    setCalibration(null)
    setDesktopPanel(null)
    setSelectedCalibrationPresetId('')
    setCalibrationPresetName('')
    setCalibrationDraft(null)
    setCalibrationLocked(false)
    setMeasurements([])
    setBoxEditor(null)
    setDragOrigin(null)
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setTool('measure')
    setStatus('Image unloaded · open an image to begin')
  }

  const toImagePoint = (event: PointerEvent<HTMLCanvasElement>): Point | null => {
    const canvas = canvasRef.current
    if (!canvas || !imageSize || !viewRef.current) return null
    const bounds = viewRef.current.getBoundingClientRect()
    const fitScale = Math.min((bounds.width - 64) / imageSize.x, (bounds.height - 64) / imageSize.y)
    const scale = Math.max(0.01, fitScale * zoom)
    const left = (bounds.width - imageSize.x * scale) / 2 + pan.x
    const top = (bounds.height - imageSize.y * scale) / 2 + pan.y
    const point = { x: (event.clientX - bounds.left - left) / scale, y: (event.clientY - bounds.top - top) / scale }
    if (point.x < 0 || point.y < 0 || point.x > imageSize.x || point.y > imageSize.y) return null
    return point
  }

  const findBoxAtPoint = (point: Point) => {
    return [...measurements].reverse().find((measurement): measurement is Extract<Measurement, { kind: 'box' }> => {
      return measurement.kind === 'box' && boxContainsPoint(measurement.rect, point)
    }) ?? null
  }

  const detectAtPoint = async (point: Point) => {
    const image = imageRef.current
    if (!image || !calibration || detecting || pointDetectionRef.current) return
    if (!detectionLimitsValid) {
      setStatus('Invalid detection limits · check minimum and maximum object area')
      return
    }
    const epoch = detectionEpochRef.current
    const isCurrent = () => imageRef.current === image && detectionEpochRef.current === epoch &&
      interactionRef.current.calibration === calibration && interactionRef.current.tool === 'measure'
    pointDetectionRef.current = true
    lastDetectionPointRef.current = point
    setDetecting(true)
    setStatus('Finding the clicked object…')
    try {
      const object = await detectClickedObject(image, point, 'auto', minimumObjectArea, detectionSensitivity, maximumObjectArea, noiseFilter, recoverNearby, closingStrength)
      if (!isCurrent()) return
      if (!object) {
        setStatus('No object found at that point · try another point or drag a manual box')
        setDetectionNotice({ imageUrl })
        return
      }
      const objectId = `clicked-${crypto.randomUUID()}`
      setBoxEditor({ objectId, measurementId: null, rect: object, nearby: object.nearby })
      setStatus(selectingReference
        ? 'Refine the reference spore box · accept to set it as the reference'
        : object.nearby ? 'Nearby object selected · review the box before accepting' : 'Review the detected box · accept to measure or cancel to discard')
    } catch {
      if (isCurrent()) setStatus('Detection failed · try again or drag a manual box')
    } finally {
      pointDetectionRef.current = false
      setDetecting(false)
    }
  }

  const resetAutoDetect = () => {
    referenceTokenRef.current += 1
    detectionEpochRef.current += 1
    matchingWorkerRef.current?.terminate()
    matchingWorkerRef.current = null
    matchingWorkerRejectRef.current?.(new Error('Detection cancelled'))
    matchingWorkerRejectRef.current = null
    if (selectingReference || editingReviewId) setBoxEditor(null)
    setSelectingReference(false)
    setSporeReference(null)
    setMobileDetectionResultsOpen(false)
    setMatchingBusy(false)
    setDetectionReview(null)
    setDetectionReviewError(null)
    setEditingReviewId(null)
    setRecordingDetections(false)
    setRejectingDetection(false)
    setIncludeTentativeMeasurements(false)
    setShowRejectedOutlines(false)
    setManualStart(null)
    setManualDraft(null)
    setDetecting(false)
  }

  const startAutoDetect = () => {
    if (!calibration || detecting || matchingBusy || isMobile && mobileDetectionStage === 'exhausted') return
    resetAutoDetect()
    setMobilePanel(null)
    setTool('measure')
    setCalibrationDraft(null)
    const measuredBoxes = measurements.flatMap((measurement) => measurement.kind === 'box' ? [measurement.rect] : [])
    if (measuredBoxes.length >= LEARNED_REFERENCE_MINIMUM) {
      const learned = learnedReferenceBoxes(measuredBoxes)
      setSporeReference({
        ...learned,
        source: 'learned',
        features: null,
        matches: null,
      })
      setStatus('Analysing reference spore…')
      return
    }
    setSelectingReference(true)
    setStatus('Click a representative spore to use as the reference')
  }

  const cancelAutoDetect = () => {
    const wasRunning = matchingBusy || detecting
    resetAutoDetect()
    setStatus(wasRunning ? 'Detection cancelled' : 'Reference selection cancelled')
  }

  const discardAutoDetect = () => {
    resetAutoDetect()
    setStatus('Reference spore cleared')
  }

  const closeMobilePanel = () => {
    setMobilePanel(null)
    document.querySelector<HTMLButtonElement>(mobilePanel === 'detection' || mobilePanel === 'scale' && calibration
      ? '.mobile-menu-toggle'
      : `.mobile-workflow [data-panel="${mobilePanel}"]`)?.focus()
  }

  const closeMobileDetectionResults = () => {
    setMobileDetectionResultsOpen(false)
    requestAnimationFrame(() => {
      const target = document.querySelector<HTMLButtonElement>('.mobile-workflow [data-action="auto-detect"]:not(:disabled)')
        ?? document.querySelector<HTMLButtonElement>('.mobile-menu-toggle')
      target?.focus()
    })
  }

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'touch') {
      touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (touchPointersRef.current.size >= 2) {
        const [a, b] = [...touchPointersRef.current.values()]
        pinchRef.current = { distance: Math.max(1, distance(a, b)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, zoom, pan }
        measurementGestureRef.current = null
        calibrationHandleRef.current = null
        calibrationTapRef.current = null
        setDragOrigin(null)
        setManualStart(null)
        setManualDraft(null)
        return
      }
    }
    if (!calibration && tool !== 'calibrate' && tool !== 'pan') return
    setDetectionNotice(null)
    if (tool === 'pan' || event.button === 1) {
      setDragOrigin({ x: event.clientX - pan.x, y: event.clientY - pan.y })
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    if (event.button !== 0 || detecting) return
    const point = toImagePoint(event)
    if (!point) return
    if (tool === 'select') {
      const measuredBox = findBoxAtPoint(point)
      if (measuredBox) {
        setBoxEditor({ objectId: measuredBox.objectId, measurementId: measuredBox.id, rect: measuredBox.rect })
        return
      }
      setStatus('Click inside a saved measurement box')
    } else if (tool === 'calibrate') {
      if (calibrationDraft && viewRef.current && imageSize) {
        const bounds = viewRef.current.getBoundingClientRect()
        const scale = Math.max(0.01, Math.min((bounds.width - 64) / imageSize.x, (bounds.height - 64) / imageSize.y) * zoom)
        const startGap = distance(point, calibrationDraft.start) * scale
        const endGap = calibrationLocked ? distance(point, calibrationDraft.end) * scale : Infinity
        const grabRadius = 32
        if (Math.min(startGap, endGap) <= grabRadius) {
          const key = startGap <= endGap ? 'start' : 'end'
          calibrationTapRef.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, point, key }
          if (calibrationLocked) calibrationHandleRef.current = { pointerId: event.pointerId, key }
          event.currentTarget.setPointerCapture(event.pointerId)
          return
        }
        if (calibrationLocked) return
      }
      if (!calibrationDraft || !calibrationLocked) {
        // Touch commits on release so a pinch started by a second finger doesn't drop a point.
        if (event.pointerType === 'touch') calibrationTapRef.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, point }
        else placeCalibrationPoint(point)
      }
    } else if (tool === 'measure') {
      measurementGestureRef.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, moved: false }
      setManualStart(point)
      setManualDraft({ x: point.x, y: point.y, width: 0, height: 0 })
      event.currentTarget.setPointerCapture(event.pointerId)
      setStatus('Drag to draw a manual measurement box')
    }
  }

  const placeCalibrationPoint = (point: Point, key?: 'start' | 'end') => {
    if (calibrationDraft && key) {
      setCalibrationDraft(calibrationLocked ? { ...calibrationDraft, [key]: point } : { start: point, end: point })
    } else if (!calibrationDraft) {
      setCalibrationDraft({ start: point, end: point })
      setCalibrationLocked(false)
    } else if (!calibrationLocked) {
      setCalibrationDraft({ ...calibrationDraft, end: point })
      setCalibrationLocked(true)
      setCalibrationEntering(false)
      setKnownLength('')
      setStatus('Position both ends precisely (pinch to zoom, drag with two fingers), then enter the distance')
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'touch' && touchPointersRef.current.has(event.pointerId)) {
      touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      const pinch = pinchRef.current
      if (pinch && touchPointersRef.current.size >= 2 && viewRef.current) {
        const [a, b] = [...touchPointersRef.current.values()]
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
        const bounds = viewRef.current.getBoundingClientRect()
        const nextZoom = clampZoom(pinch.zoom * distance(a, b) / pinch.distance)
        const ratio = nextZoom / pinch.zoom
        const from = { x: pinch.mid.x - bounds.left - bounds.width / 2, y: pinch.mid.y - bounds.top - bounds.height / 2 }
        const to = { x: mid.x - bounds.left - bounds.width / 2, y: mid.y - bounds.top - bounds.height / 2 }
        setZoom(nextZoom)
        setPan({ x: to.x - (from.x - pinch.pan.x) * ratio, y: to.y - (from.y - pinch.pan.y) * ratio })
        return
      }
    }
    if (dragOrigin) {
      setPan({ x: event.clientX - dragOrigin.x, y: event.clientY - dragOrigin.y })
      return
    }
    const gesture = measurementGestureRef.current
    if (gesture && gesture.pointerId === event.pointerId && distance(gesture.start, { x: event.clientX, y: event.clientY }) > 5) gesture.moved = true
    const point = toImagePoint(event)
    const handle = calibrationHandleRef.current
    if (handle && handle.pointerId === event.pointerId && point && calibrationDraft) {
      setCalibrationDraft({ ...calibrationDraft, [handle.key]: point })
      return
    }
    if (point && tool === 'measure' && manualStart) {
      setManualDraft(regionBetween(manualStart, point))
    } else if (point && tool === 'calibrate' && calibrationDraft && !calibrationLocked) {
      setCalibrationDraft({ ...calibrationDraft, end: point })
    }
  }

  const finishCanvasPointer = (event: PointerEvent<HTMLCanvasElement>) => {
    touchPointersRef.current.delete(event.pointerId)
    if (touchPointersRef.current.size < 2) pinchRef.current = null
    const tap = calibrationTapRef.current
    calibrationTapRef.current = null
    if (tap && tap.pointerId === event.pointerId && distance(tap.start, { x: event.clientX, y: event.clientY }) <= 8) placeCalibrationPoint(toImagePoint(event) ?? tap.point, tap.key)
    setDragOrigin(null)
    calibrationHandleRef.current = null
    if (!calibration || event.button !== 0) return
    if (tool !== 'measure' || !manualStart || !manualDraft || !imageSize) return
    const gesture = measurementGestureRef.current
    measurementGestureRef.current = null
    const end = toImagePoint(event)
    const region = end ? regionBetween(manualStart, end) : manualDraft
    setManualStart(null)
    setManualDraft(null)
    if (gesture && gesture.pointerId === event.pointerId && !gesture.moved && distance(gesture.start, { x: event.clientX, y: event.clientY }) <= 5 && end) {
      const measuredBox = findBoxAtPoint(end)
      if (measuredBox) {
        setBoxEditor({ objectId: measuredBox.objectId, measurementId: measuredBox.id, rect: measuredBox.rect })
        return
      }
      void detectAtPoint(end)
      return
    }
    if (region.width < 8 || region.height < 8) {
      setStatus('Drag a larger box to measure')
      return
    }
    const objectId = `manual-${Date.now()}`
    setBoxEditor({ objectId, measurementId: null, rect: boxFromRegion(region) })
    setStatus('Adjust box dimensions and accept to add the measurement')
  }

  const collapseScale = () => {
    setDesktopPanel(null)
    requestAnimationFrame(() => {
      if (scaleToggleRef.current?.getClientRects().length) scaleToggleRef.current.focus({ preventScroll: true })
    })
  }

  const startCalibration = () => {
    setMobilePanel(null)
    setAutoCalibrationActive(false)
    setTool('calibrate')
    setCalibrationDraft(null)
    setCalibrationLocked(false)
    setStatus('Click two points on a known scale bar')
  }

  const applyCalibrationPreset = (presetId: string) => {
    const preset = savedCalibrationPresets.find((entry) => entry.id === presetId)
    if (!preset) return
    setSelectedCalibrationPresetId(preset.id)
    setCalibrationPresetName(preset.name)
    setAutoCalibrationActive(preset.id === autoCalibrationPreset?.id)
    setCalibration(preset.calibration)
    collapseScale()
    applyDetectionAreaDefaults(preset.calibration, imageSize?.x ?? 0)
    setCalibrationDraft(null)
    setCalibrationLocked(false)
    setTool('measure')
    setStatus(`Calibration applied · ${preset.name}`)
  }

  const persistCalibrationPreset = async (id: string, name: string, renameOnly = false) => {
    const source = savedCalibrationPresets.find((entry) => entry.id === id)
    const presetCalibration = renameOnly ? source?.calibration : calibration
    if (!presetCalibration || calibrationPresetBusy) return
    const trimmedName = name.trim()
    if (!trimmedName) return
    const duplicate = savedCalibrationPresets.find((entry) => entry.id !== id && entry.name.toLocaleLowerCase() === trimmedName.toLocaleLowerCase())
    if (duplicate && !window.confirm(t('Replace calibration preset {name}?', { name: duplicate.name }))) return
    const preset: CalibrationPreset = {
      id: duplicate?.id ?? id,
      name: trimmedName,
      calibration: presetCalibration,
      updatedAt: Date.now(),
    }
    setCalibrationPresetBusy(true)
    setCalibrationPresetError('')
    try {
      const saved = await saveCalibrationPreset(preset)
      if (source && duplicate) await deleteCalibrationPreset(id)
      setSavedCalibrationPresets((current) => [saved, ...current.filter((entry) => entry.id !== saved.id && !(source && duplicate && entry.id === id))])
      setSelectedCalibrationPresetId(saved.id)
      setCalibrationPresetName(saved.name)
      if (autoCalibrationPreset?.id === id || autoCalibrationPreset?.id === duplicate?.id) {
        const updatedAutoPreset = { id: saved.id, name: saved.name, calibration: saved.calibration }
        setAutoCalibrationPreset(updatedAutoPreset)
        saveAutoCalibrationPreset(updatedAutoPreset)
        if (!renameOnly) setAutoCalibrationActive(true)
      }
      setStatus(`Calibration preset saved · ${saved.name}`)
    } catch {
      setCalibrationPresetError(renameOnly ? 'Could not rename calibration preset' : 'Could not save calibration preset')
      try {
        setSavedCalibrationPresets(await listCalibrationPresets())
      } catch {
        setCalibrationPresetError('Could not load calibration presets')
      }
    } finally {
      setCalibrationPresetBusy(false)
    }
  }

  const saveCalibration = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!calibrationDraft) return
    const length = Number(knownLength)
    const pixels = distance(calibrationDraft.start, calibrationDraft.end)
    if (!Number.isFinite(length) || !Number.isFinite(pixels) || length <= 0 || pixels <= 0) return
    const nextCalibration = { pixelsPerUnit: pixels / length, unit: calibrationUnit }
    setAutoCalibrationActive(false)
    setCalibration(nextCalibration)
    collapseScale()
    applyDetectionAreaDefaults(nextCalibration, imageSize?.x ?? 0)
    setCalibrationDraft(null)
    setCalibrationLocked(false)
    setTool('measure')
    setStatus(`Scale set · ${calibrationUnit} per ${length}`)
  }

  const exportStem = imageName.replace(/\.[^.]+$/, '') || 'mycrometer'

  const exportCsv = (csv: string, fileName: string) => {
    void downloadCsv(csv, fileName).catch(() => setStatus('Could not save CSV. Please try exporting again.'))
  }

  const saveImageToSet = () => {
    if (!calibration || !imageSize || !imageId || !imageBlob || !measurements.length || summaryOutlinePending) return
    const snapshot: MeasurementSetImage = {
      id: imageId,
      imageName,
      imageWidth: imageSize.x,
      imageHeight: imageSize.y,
      calibration,
      measurements,
      ...(currentSummaryOutline && { summaryOutline: currentSummaryOutline }),
    }
    const record = createImageRecord(imageId, imageBlob, snapshot)
    const nextSnapshots = setSnapshots.some((entry) => entry.id === imageId)
      ? setSnapshots.map((entry) => entry.id === imageId ? record : entry)
      : [...setSnapshots, record]
    if (projectBinaryBytes(nextSnapshots, setAttachments) > MAX_PROJECT_BYTES) {
      setAttachmentError('Set files exceed the 128 MiB project limit.')
      return
    }
    setAttachmentError('')
    setMeasurementSet((current) => current.some((image) => image.id === imageId)
      ? current.map((image) => image.id === imageId ? snapshot : image)
      : [...current, snapshot])
    setSetSnapshots((current) => current.some((entry) => entry.id === imageId)
      ? current.map((entry) => entry.id === imageId ? record : entry)
      : [...current, record])
    setStatus(`${imageName} saved to measurement set`)
  }

  const addSetAttachments = (files: File[]) => {
    if (!files.length) return
    if (files.some((file) => !validAttachmentName(file.name))) {
      setAttachmentError('An attachment has an invalid filename.')
      return
    }
    if (setAttachments.length + files.length > MAX_SET_ATTACHMENTS) {
      setAttachmentError('A set can contain at most 100 attachments.')
      return
    }
    const additions: SetAttachment[] = files.map((file) => ({ id: crypto.randomUUID(), name: file.name, type: file.type, blob: file }))
    if (projectBinaryBytes(setSnapshots, [...setAttachments, ...additions]) > MAX_PROJECT_BYTES) {
      setAttachmentError('Set files exceed the 128 MiB project limit.')
      return
    }
    setAttachmentError('')
    const additionalBytes = files.reduce((total, file) => total + file.size, 0)
    setAttachmentQuotaWarning(storageEstimate?.quota !== undefined && storageEstimate.usage !== undefined && additionalBytes > storageEstimate.quota - storageEstimate.usage
      ? 'These files may exceed the available browser storage.' : '')
    setSetAttachments((current) => [...current, ...additions])
  }

  const exportRawCsv = () => {
    if (!calibration || !measurements.length) return
    exportCsv(rawMeasurementsCsv(measurements, calibration), `${exportStem}-measurements.csv`)
  }

  const exportDetectedSpores = () => {
    if (!calibration || !imageSize || matchingBusy || !exportableDetections.length) return
    try {
      const detectedMeasurements = detectionsToMeasurements(exportableDetections)
      exportCsv(imageRecordCsv(detectedMeasurements, calibration, imageName, imageSize), `${exportStem}-autodetected.csv`)
    } catch {
      setStatus('Could not export detected spores')
    }
  }

  const openDetectionReview = () => {
    if (!calibration || matchingBusy || recordingDetections || !exportableDetections.length) return
    const matchesById = new Map(sporeReference?.matches?.matches.map((match) => [match.id, match]))
    setDetectionReview(exportableDetections.map((detection) => ({
      ...detection,
      confidenceCandidate: matchesById.get(detection.id),
    })))
    setDetectionReviewError(null)
  }

  const resetReviewRejections = () => {
    reviewRejectionsRef.current = []
    setReviewRejections([])
  }

  const clearReviewRejections = () => {
    resetReviewRejections()
    setRejectionReset((current) => current + 1)
    setStatus('Rejections cleared · these objects can be detected again')
  }

  const rejectReviewedDetection = async (id: string) => {
    if (recordingDetections || rejectingDetection) return false
    const detection = detectionReview?.find((item) => item.id === id)
    const image = imageRef.current
    const token = referenceTokenRef.current
    if (!detection || !image) return false
    setDetectionReviewError(null)
    if (id === 'reference-spore') {
      setDetectionReview((current) => current?.filter((item) => item.id !== id) ?? null)
      return true
    }
    setRejectingDetection(true)
    try {
      const features = await extractReferenceFeatures(image, detection, matchingSettings.smoothing, matchingSettings.sensitivity)
      const cv = await loadOpenCv()
      if (imageRef.current !== image || referenceTokenRef.current !== token) return false
      const updated = [...reviewRejectionsRef.current, { box: { ...detection }, features }]
      reviewRejectionsRef.current = updated
      setReviewRejections(updated)
      setDetectionReview((current) => current?.filter((item) => !overlapsReviewedRejection(cv, item, updated)) ?? null)
      setSporeReference((current) => current?.matches ? {
        ...current,
        matches: { ...current.matches, matches: current.matches.matches.filter((match) => !overlapsReviewedRejection(cv, match, updated)) },
      } : current)
      setStatus('Detection rejected · it will stay excluded for this image')
      return true
    } catch (error) {
      if (imageRef.current === image && referenceTokenRef.current === token) {
        console.error('Could not learn rejected detection', error)
        setDetectionReviewError('Could not remember rejected detection · try again')
      }
      return false
    } finally {
      if (imageRef.current === image && referenceTokenRef.current === token) setRejectingDetection(false)
    }
  }

  const acceptReviewedDetections = async () => {
    const reviewCandidates = scoredReview ?? detectionReview
    if (!calibration || matchingBusy || recordingDetections || rejectingDetection || !reviewCandidates?.length) return
    const image = imageRef.current
    const token = referenceTokenRef.current
    if (!image) return
    setRecordingDetections(true)
    setDetectionReviewError(null)
    try {
      const cv = await loadOpenCv()
      if (imageRef.current !== image || referenceTokenRef.current !== token) return
      const currentMeasurements = measurementsRef.current
      const boxes = currentMeasurements.flatMap((measurement) => measurement.kind === 'box' ? [measurement.rect] : [])
      const additions: DetectionReviewItem[] = []
      for (const detection of reviewCandidates) {
        if ([...boxes, ...additions].some((box) => boxIntersectionOverUnion(cv, detection, box) >= 0.5)) continue
        additions.push(detection)
      }
      if (currentMeasurements.length + additions.length > MAX_IMAGE_RECORD_MEASUREMENTS) {
        setStatus('Measurement limit reached · remove candidates and try again')
        setDetectionReviewError('Measurement limit reached · remove candidates and try again')
        return
      }
      if (additions.length) {
        setMeasurements([...currentMeasurements, ...detectionsToMeasurements(additions, currentMeasurements)])
        setStatus('Detected spores recorded · overlapping measurements skipped')
      } else {
        setStatus('No new measurements added · all detections overlap existing boxes')
      }
      resetAutoDetect()
      if (isMobile) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.mobile-workflow [data-panel="measurements"]')?.focus())
    } catch {
      if (referenceTokenRef.current === token) {
        setStatus('Could not record detected spores')
        setDetectionReviewError('Could not record detected spores')
      }
    } finally {
      if (referenceTokenRef.current === token) setRecordingDetections(false)
    }
  }

  const exportProject = async (records: StoredImageRecord[], set?: StoredMeasurementSet) => {
    try {
      const blob = await exportProjectBundle(records, set)
      const link = document.createElement('a')
      const url = URL.createObjectURL(blob)
      link.href = url
      const name = set ? set.name : records[0].metadata.imageName.replace(/\.[^.]+$/, '')
      const stem = name.trim().replace(/[^a-z0-9_-]+/gi, '_') || 'mycrometer'
      link.download = `${stem}-${set ? 'set' : 'image'}.zip`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Project export failed') }
  }

  const exportActiveImageRecord = () => {
    if (!imageSize || !imageBlob || summaryOutlinePending) return
    void exportProject([createImageRecord(imageId, imageBlob, { imageName, imageWidth: imageSize.x, imageHeight: imageSize.y, calibration, measurements, ...(currentSummaryOutline && { summaryOutline: currentSummaryOutline }) })])
  }

  const activeSet = (): StoredMeasurementSet => ({ id: setId, name: setName.trim() || 'Measurement set', unit: setUnit, updatedAt: Date.now(), imageRecordIdsList: setSnapshots.map((entry) => entry.id), images: setSnapshots, attachments: setAttachments })

  const exportActiveProject = () => {
    if (!setSnapshots.length) {
      exportActiveImageRecord()
      return
    }
    const record = activeSet()
    void exportProject(record.images, record)
  }

  const openStoredImageRecord = (record: StoredImageRecord) => {
    setLibraryOpen(false)
    loadImage(URL.createObjectURL(record.imageBlob), record.metadata.imageName, record.metadata, record.id, record.imageBlob)
  }

  const openStoredSet = (record: StoredMeasurementSet) => {
    setSetId(record.id)
    setSetName(record.name)
    setSetUnit(record.unit)
    setSetSnapshots(record.images)
    setSetAttachments(record.attachments)
    setAttachmentError('')
    setAttachmentQuotaWarning('')
    setSetSaveError('')
    setMeasurementSet(record.images.map((entry) => ({ ...entry.metadata, id: entry.id })) as MeasurementSetImage[])
    if (record.images[0]) openStoredImageRecord(record.images[0])
    else setLibraryOpen(false)
  }

  const removeProject = async (id: string, kind: 'image-record' | 'set') => {
    if ((kind === 'image-record' && id === imageId) || (kind === 'set' && id === setId && setSnapshots.length > 0)) return
    try {
      await deleteProject(id, kind)
      if (kind === 'image-record') setSavedImageRecords((current) => current.filter((entry) => entry.id !== id))
      else setSavedSets((current) => current.filter((entry) => entry.id !== id))
    } catch { setStorageStatus('Could not delete saved project') }
  }

  const removeProjects = async (projects: { id: string; kind: 'image-record' | 'set' }[]) => {
    const deletable = projects.filter((project) =>
      (project.kind !== 'image-record' || project.id !== imageId) &&
      (project.kind !== 'set' || project.id !== setId || setSnapshots.length === 0))
    if (!deletable.length || !window.confirm(t('Delete {count} selected projects?', { count: deletable.length }))) return false
    try {
      await deleteProjects(deletable)
      const deletedImageIds = new Set(deletable.filter((project) => project.kind === 'image-record').map((project) => project.id))
      const deletedSetIds = new Set(deletable.filter((project) => project.kind === 'set').map((project) => project.id))
      setSavedImageRecords((current) => current.filter((record) => !deletedImageIds.has(record.id)))
      setSavedSets((current) => current.filter((record) => !deletedSetIds.has(record.id)))
      return true
    } catch {
      setStorageStatus('Could not delete saved project')
      return false
    }
  }

  const newSet = () => {
    setSetId(crypto.randomUUID())
    setSetName('')
    setSetSnapshots([])
    setSetAttachments([])
    setAttachmentError('')
    setAttachmentQuotaWarning('')
    setSetSaveError('')
    setMeasurementSet([])
  }

  const closeCurrentWork = () => {
    setSetId(crypto.randomUUID())
    setSetName('')
    setSetUnit('µm')
    setSetSnapshots([])
    setSetAttachments([])
    setAttachmentError('')
    setAttachmentQuotaWarning('')
    setSetSaveError('')
    setMeasurementSet([])
    unloadImage()
  }

  const removeSetImage = (id: string) => {
    if (setSnapshots.length === 1) { void removeProject(setId, 'set'); return }
    setSetSnapshots((current) => current.filter((entry) => entry.id !== id))
    setMeasurementSet((current) => current.filter((entry) => entry.id !== id))
  }

  const processImage = async (crop: ImageCrop, reduction: number) => {
    if (!imageRef.current || !imageSize) throw new Error(t('No image loaded'))
    if (!cropContainsBounds(crop, measurementBounds)) throw new Error(t('The crop must include all existing measurements.'))
    if ((calibration || measurements.length) && reduction !== 1) throw new Error(t('Cropping keeps the original pixel scale and measurements.'))
    const sourceEpoch = imageLoadEpochRef.current
    const sourceImage = imageRef.current
    setCropBusy(true)
    try {
      const png = await resampleMicroscopeImage(sourceImage, crop, reduction)
      if (sourceEpoch !== imageLoadEpochRef.current || sourceImage !== imageRef.current) throw new Error(t('Image changed while cropping. Please try again.'))
      const croppedName = `${exportStem}-crop.png`
      const imageRecord = calibration || measurements.length ? {
        imageName: croppedName, imageWidth: crop.width, imageHeight: crop.height,
        calibration, measurements: translateCroppedMeasurements(measurements, crop),
      } : null
      setProcessingOpen(false)
      setMobilePanel(null)
      loadImage(URL.createObjectURL(png), croppedName, imageRecord, undefined, png, true)
    } finally {
      setCropBusy(false)
    }
  }

  const openCrop = () => {
    if (!imageSize) return
    setCrop({ x: 0, y: 0, width: imageSize.x, height: imageSize.y })
    setReduction(1)
    setProcessingOpen(true)
    setMobilePanel('crop')
  }

  const clearMeasurements = () => {
    if (!calibration) return
    setMeasurements([])
    setManualStart(null)
    setManualDraft(null)
    setStatus('Measurements cleared')
  }

  const openMeasurementEditor = (measurement: Measurement) => {
    if (!calibration) return
    const rect = measurement.kind === 'box'
      ? longAxisFirst(measurement.rect)
      : boxFromRegion(regionBetween(measurement.start, measurement.end))
    const objectId = measurement.kind === 'box' ? measurement.objectId : `manual-${measurement.id}`
    setSelectingReference(false)
    setBoxEditor({ objectId, measurementId: measurement.id, rect })
  }

  const acceptBoxEdit = () => {
    if (!calibration || !boxEditor) return
    const rect = longAxisFirst(boxEditor.rect)
    if (editingReviewId) {
      setDetectionReview((current) => current?.map((detection) =>
        detection.id === editingReviewId ? { ...detection, ...rect } : detection) ?? null)
      setDetectionReviewError(null)
      setBoxEditor(null)
      setEditingReviewId(null)
      return
    }
    if (selectingReference) {
      referenceTokenRef.current += 1
      setSporeReference({ rect, source: 'manual', features: null, matches: null })
      setSelectingReference(false)
      setBoxEditor(null)
      setMobilePanel(null)
      setStatus('Analysing reference spore…')
      return
    }
    const existingIndex = measurements.findIndex((measurement) => measurement.id === boxEditor.measurementId)
    const name = existingIndex >= 0
      ? measurements[existingIndex].name
      : `B${measurements.filter((measurement) => measurement.kind === 'box').length + 1}`
    setMeasurements((current) => {
      const currentIndex = boxEditor.measurementId === null ? -1 : current.findIndex((measurement) => measurement.id === boxEditor.measurementId)
      if (currentIndex >= 0) {
        return current.map((measurement) => measurement.id === boxEditor.measurementId
            ? { id: measurement.id, kind: 'box', objectId: boxEditor.objectId, rect, name: measurement.name }
          : measurement)
      }
          return [...current, { id: Date.now(), kind: 'box', objectId: boxEditor.objectId, rect, name }]
    })
    setBoxEditor(null)
    const pixelsPerUnit = calibration?.pixelsPerUnit ?? 1
    const unit = calibration?.unit ?? 'px'
    setStatus(`Box accepted · ${formatLength(rect.width / pixelsPerUnit)} × ${formatLength(rect.height / pixelsPerUnit)} ${unit}`)
  }

  const onWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!imageSize) return
    event.preventDefault()
    if (!viewRef.current) return
    const nextZoom = clampZoom(zoom * (event.deltaY < 0 ? 1.12 : 0.89))
    const ratio = nextZoom / zoom
    const bounds = viewRef.current.getBoundingClientRect()
    const cursor = { x: event.clientX - bounds.left - bounds.width / 2, y: event.clientY - bounds.top - bounds.height / 2 }
    setZoom(nextZoom)
    setPan({ x: cursor.x - (cursor.x - pan.x) * ratio, y: cursor.y - (cursor.y - pan.y) * ratio })
  }

  const setFit = () => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }

  const scaleText = calibration ? `1 ${calibration.unit} = ${calibration.pixelsPerUnit.toFixed(2)} px` : t('Not calibrated')
  const activeCalibrationPresetName = savedCalibrationPresets.find((preset) => preset.id === autoCalibrationPreset?.id)?.name ?? autoCalibrationPreset?.name
  const panelTitle = processingOpen ? calibration || measurements.length ? 'Crop image' : 'Crop and resample' : calibration || measurements.length ? 'Measurements' : imageSize ? 'Image scale' : setSnapshots.length ? 'Measurement set' : 'Open image'
  const boxMeasurements = measurements.filter((measurement): measurement is Extract<Measurement, { kind: 'box' }> => measurement.kind === 'box')
    .map((measurement) => ({ ...measurement, rect: longAxisFirst(measurement.rect) }))
  const pixelsPerUnit = calibration?.pixelsPerUnit ?? 1
  const overviewLengths = boxMeasurements.map((measurement) => measurement.rect.width / pixelsPerUnit)
  const overviewWidths = boxMeasurements.map((measurement) => measurement.rect.height / pixelsPerUnit)
  const overviewQ = boxMeasurements.map((measurement) => measurement.rect.width / measurement.rect.height)
  const lengthStats = summarize(overviewLengths)
  const widthStats = summarize(overviewWidths)
  const qStats = summarize(overviewQ)
  const measurementUnit = calibration?.unit ?? 'px'
  const mycologicalTitle = boxMeasurements.length
    ? formatMycologicalSummary(lengthStats, widthStats, qStats, measurementUnit, summarySettings, t('SD n/a'))
    : t('Add box measurements to calculate the spore summary.')
  const summaryMethodLabels: Record<SummaryMethod, string> = {
    'p10-p90': 'MYCOLOGICAL SUMMARY · 10–90 PERCENTILES',
    'p05-p95': 'MYCOLOGICAL SUMMARY · 5–95 PERCENTILES',
    sd1: 'MYCOLOGICAL SUMMARY · MEAN ± 1 SD',
    sd2: 'MYCOLOGICAL SUMMARY · MEAN ± 2 SD',
  }
  const setBoxes = measurementSetBoxes(measurementSet, setUnit)
  const setLengthStats = summarize(setBoxes.map((box) => box.length))
  const setWidthStats = summarize(setBoxes.map((box) => box.width))
  const setQStats = summarize(setBoxes.map((box) => box.q))
  const setMeasurementCount = measurementSet.reduce((total, image) => total + image.measurements.length, 0)
  const setFileBytes = projectBinaryBytes(setSnapshots, setAttachments)
  const attachmentWarning = attachmentQuotaWarning || (setFileBytes >= MAX_PROJECT_BYTES * 0.9
    ? 'Set files are close to the 128 MiB project limit.'
    : storageEstimate?.quota && storageEstimate.usage !== undefined && storageEstimate.usage >= storageEstimate.quota * 0.9
      ? 'Browser storage is nearly full.' : '')
  const currentImageInSet = measurementSet.some((image) => image.id === imageId)
  const cropViewTransform = imageSize && canvasSize.x > 0 && canvasSize.y > 0 ? (() => {
    const scale = Math.max(0.01, Math.min((canvasSize.x - 64) / imageSize.x, (canvasSize.y - 64) / imageSize.y) * zoom)
    return { scale, left: (canvasSize.x - imageSize.x * scale) / 2 + pan.x, top: (canvasSize.y - imageSize.y * scale) / 2 + pan.y }
  })() : null
  const cropHandleLabels: Record<CropHandle, string> = {
    n: 'Resize crop top edge', ne: 'Resize crop top right corner', e: 'Resize crop right edge',
    se: 'Resize crop bottom right corner', s: 'Resize crop bottom edge', sw: 'Resize crop bottom left corner',
    w: 'Resize crop left edge', nw: 'Resize crop top left corner', move: 'Move crop',
  }
  const cropPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (cropBusy || !imageSize || !cropViewTransform || cropDragRef.current || event.button !== 0) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const point = {
      x: (event.clientX - bounds.left - cropViewTransform.left) / cropViewTransform.scale,
      y: (event.clientY - bounds.top - cropViewTransform.top) / cropViewTransform.scale,
    }
    if (point.x < 0 || point.y < 0 || point.x > imageSize.x || point.y > imageSize.y) return
    let handle = (event.target as HTMLElement).closest<HTMLElement>('[data-crop-handle]')?.dataset.cropHandle as CropHandle | undefined
    if (handle === 'move' && crop.width === imageSize.x && crop.height === imageSize.y) handle = undefined
    cropDragRef.current = {
      pointerId: event.pointerId,
      x: Math.max(0, Math.min(imageSize.x - 1, Math.round(point.x))),
      y: Math.max(0, Math.min(imageSize.y - 1, Math.round(point.y))),
      crop: { ...crop },
      handle: handle ?? null,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const cropPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = cropDragRef.current
    if (cropBusy || !start || start.pointerId !== event.pointerId || !imageSize || !cropViewTransform) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const endX = Math.max(0, Math.min(imageSize.x, Math.round((event.clientX - bounds.left - cropViewTransform.left) / cropViewTransform.scale)))
    const endY = Math.max(0, Math.min(imageSize.y, Math.round((event.clientY - bounds.top - cropViewTransform.top) / cropViewTransform.scale)))
    const next = start.handle
      ? adjustImageCrop(start.crop, start.handle, endX - start.x, endY - start.y, imageSize.x, imageSize.y)
      : { x: Math.min(start.x, endX), y: Math.min(start.y, endY), width: Math.max(1, Math.abs(endX - start.x)), height: Math.max(1, Math.abs(endY - start.y)) }
    setCrop(constrainCropToBounds(next, measurementBounds, imageSize.x, imageSize.y, start.handle === 'move'))
  }

  const translatedStatus = translateStatus(status, locale)
  const compactStatus = translatedStatus.split(/\s+·\s+|:\s+(?![^()]*\))/, 1)[0]
  const detectionMatchSummary = sporeReference?.matches && <p className="detection-match-count" role="status">{t(
    sporeReference.source === 'manual' ? '{count} direct + split matches (+ reference)' : '{count} direct + split matches',
    { count: directSplitMatchCount },
  )}</p>
  const profileOutlines = sporeReference?.source === 'learned' ? sporeReference.features?.sampleOutlines : undefined
  const summaryOutlinePoints = useMemo(() => {
    return currentSummaryOutline ? outlineThumbnailPoints(currentSummaryOutline) : undefined
  }, [currentSummaryOutline])
  const profileOverlay = useMemo(() => {
    if (!profileOutlines || !referenceRect) return undefined
    const template = buildShapeTemplate(profileOutlines)
    if (!template) return undefined
    const maxX = Math.max(...template.points.map((point) => Math.abs(point.x)))
    const maxY = Math.max(...template.points.map((point) => Math.abs(point.y)))
    const scale = Math.min(84 / Math.max(referenceRect.width, 2 * maxX), 44 / Math.max(referenceRect.height, 2 * maxY))
    const points = template.points.map((point) => `${50 + point.x * scale},${30 + point.y * scale}`)
    return { points: [...points, points[0]].join(' '), width: referenceRect.width * scale, height: referenceRect.height * scale }
  }, [profileOutlines, referenceRect])
  const tentativeRecoveryControl = <label><input type="checkbox" checked={includeTentativeMeasurements} onChange={(event) => setIncludeTentativeMeasurements(event.target.checked)} />{sporeReference?.matches ? t('Include tentative recoveries ({count})', { count: tentativeMatchCount }) : t('Include tentative recoveries')}</label>
  const reviewDetectionsButton = (className = 'button') => <button className={className} type="button" disabled={matchingBusy || recordingDetections || !exportableDetections.length || measurements.length >= MAX_IMAGE_RECORD_MEASUREMENTS} onClick={openDetectionReview}><Plus size={16} aria-hidden="true" />{sporeReference?.matches ? t('Review detections ({count})', { count: exportableDetections.length }) : t('Review detections')}</button>
  const rejectionControls = reviewRejections.length > 0 && <div className="review-rejection-controls">
    <button className="button button-small" type="button" disabled={rejectingDetection || recordingDetections || detectionReview !== null} onClick={clearReviewRejections}>{t('Clear rejections ({count})', { count: reviewRejections.length })}</button>
    <small>{t('Kept only for this image. Similar candidates are flagged, not excluded.')}</small>
  </div>
  const showMobileDetectionResults = isMobile && mobileDetectionResultsOpen && !!sporeReference?.matches && !matchingBusy && !selectingReference && !processingOpen && !mobilePanel

  return (
    <main className="app-shell" lang={language} data-mobile-detection-results={showMobileDetectionResults}>
      <header className="topbar" onKeyDown={(event) => {
        if (event.key === 'Escape' && mobileMenuOpen) {
          setMobileMenuOpen(false)
          event.currentTarget.querySelector<HTMLButtonElement>('.mobile-menu-toggle')?.focus()
        }
      }} onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setMobileMenuOpen(false)
      }}>
        <a className="brand" href={import.meta.env.BASE_URL} aria-label={t('Mycrometer home')}>
          <span className="brand-mark" aria-hidden="true"><i /></span>
          <span>mycro<span className="brand-light">meter</span></span>
        </a>
        <div className="topbar-file" title={imageName}>{imageName || t('Untitled image')}</div>
        <button className="button button-quiet mobile-menu-toggle" type="button" aria-expanded={mobileMenuOpen} aria-controls="topbar-actions" onClick={() => setMobileMenuOpen((open) => !open)}>{t('More')}</button>
        <div id="topbar-actions" className="topbar-actions" data-mobile-open={mobileMenuOpen}>
          <span className="offline-indicator"><i />{t('Local workspace')}</span>
            <label className="language-picker"><span>{t('Language')}</span><select aria-label={t('Language')} value={language} onChange={(event) => { setLanguage(event.target.value); setMobileMenuOpen(false) }}>{Object.entries(locales).map(([code, languageLocale]) => <option key={code} value={code}>{languageLocale.languageName}</option>)}</select></label>
          {imageSize && calibration && <button className="button button-quiet mobile-scale-settings" type="button" disabled={processingOpen} aria-controls="measure-panel" onClick={() => {
            setMobileMenuOpen(false)
            setMobilePanel('scale')
            requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.mobile-panel-close')?.focus())
          }}>{t('Image scale')}</button>}
          {calibration && <button className="button button-quiet mobile-detection-settings" type="button" disabled={processingOpen} aria-controls="measure-panel" onClick={() => {
            setMobileMenuOpen(false)
            setMobilePanel('detection')
            requestAnimationFrame(() => previewButtonRef.current?.focus())
          }}><Settings2 size={16} />{t('Detection settings')}</button>}
          <button className="button button-quiet" type="button" onClick={() => { setMobileMenuOpen(false); setLibraryOpen(true) }}><FolderOpen size={16} />{t('Saved projects')}</button>
          <button className="button button-quiet" type="button" title={t('Import ZIP project or image record CSV')} onClick={() => { setMobileMenuOpen(false); importInputRef.current?.click() }}>{t('Import project')}</button>
          <input ref={importInputRef} className="visually-hidden" type="file" accept=".zip,.myproj,.csv,application/zip,text/csv,image/*" multiple onChange={handleImport} />
          <button className="button button-quiet" type="button" onClick={() => { setMobileMenuOpen(false); fileInputRef.current?.click() }}>{t(imageUrl ? 'New image' : 'Open image')}</button>
          {imageUrl && <button className="button button-unload" type="button" title={t('Unload image and clear its measurements')} onClick={() => { setMobileMenuOpen(false); unloadImage() }}><span aria-hidden="true">×</span> {t('Unload')}</button>}
          <input ref={fileInputRef} className="visually-hidden" type="file" accept="image/*" onChange={handleUpload} />
        </div>
      </header>

      <section className={`workspace ${processingOpen ? 'is-cropping' : ''}`}>
        <aside className="tool-rail" aria-label={t('Tools')}>
          {imageSize && <div className="rail-group">
            {calibration && <button className={`tool-button ${tool === 'measure' ? 'is-active' : ''}`} type="button" title={t('Measure object')} aria-label={t('Measure object')} disabled={!calibration} onClick={() => { setMobilePanel(null); setTool('measure'); setCalibrationDraft(null); setManualStart(null); setManualDraft(null) }}><span className="tool-glyph box-glyph" /></button>}
            <button className={`tool-button ${tool === 'calibrate' ? 'is-active' : ''}`} type="button" title={t('Calibrate scale')} aria-label={t('Calibrate scale')} onClick={() => { setMobilePanel(null); setTool('calibrate'); setManualStart(null); setManualDraft(null); setStatus(calibrationLocked ? 'Tap near either end or drag it to adjust, then enter the distance' : 'Click two points on a known scale bar') }}><span className="tool-glyph calibrate-glyph" /></button>
            {calibration && measurements.length > 0 && <button className={`tool-button ${tool === 'select' ? 'is-active' : ''}`} type="button" title={t('Select or edit a box')} aria-label={t('Select or edit a box')} disabled={!calibration || !measurements.length} onClick={() => { setMobilePanel(null); setTool('select') }}><span className="tool-glyph select-glyph"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5v12l3.2-3.1 2.1 4.6 2-.9-2.1-4.5H12z" /></svg></span></button>}
            <button className={`tool-button ${tool === 'pan' ? 'is-active' : ''}`} type="button" title={t('Pan image')} aria-label={t('Pan image')} onClick={() => { setMobilePanel(null); setTool('pan') }}><span className="tool-glyph pan-glyph" /></button>
            <button className="tool-button" type="button" title={t('New image')} aria-label={t('New image')} onClick={() => fileInputRef.current?.click()}><ImageIcon size={16} aria-hidden="true" /></button>
          </div>}
          {calibration && (measurements.length > 0 || manualStart) && <>
          <div className="rail-divider" />
          <div className="rail-group">
            <button className="tool-button" type="button" title={t('Undo last measurement')} aria-label={t('Undo last measurement')} disabled={!calibration || (!measurements.length && !manualStart)} onClick={() => { if (manualStart) { setManualStart(null); setManualDraft(null) } else setMeasurements((items) => items.slice(0, -1)) }}><span className="tool-glyph undo-glyph" /></button>
            <button className="tool-button" type="button" title={t('Clear measurements')} aria-label={t('Clear measurements')} disabled={!calibration || !measurements.length} onClick={clearMeasurements}><span className="tool-glyph clear-glyph" /></button>
          </div>
          </>}
          <div className="rail-spacer" />
          {imageSize && <div className="rail-zoom">
            <button className="tool-button small-tool" type="button" title={t('Zoom in')} aria-label={t('Zoom in')} onClick={() => setZoom((value) => clampZoom(value * 1.2))}>+</button>
            <span>{Math.round(zoom * 100)}%</span>
            <button className="tool-button small-tool" type="button" title={t('Zoom out')} aria-label={t('Zoom out')} onClick={() => setZoom((value) => clampZoom(value / 1.2))}>−</button>
            <button className="tool-button small-tool fit-button" type="button" title={t('Fit image')} aria-label={t('Fit image')} onClick={setFit}>{t('Fit')}</button>
          </div>}
        </aside>

        <div className="image-column">
          <div className="canvas-toolbar">
            <div className="canvas-context">
              <span className="context-label">{t('IMAGE')}</span>
              <span className="context-value">{imageSize ? `${imageSize.x} × ${imageSize.y} px` : t('Waiting for image')}</span>
            </div>
            <div className="canvas-status" title={translatedStatus}>
              <span className={`tool-dot ${tool}`} />
              <span className="canvas-status-full">{translatedStatus}</span>
              <span className="canvas-status-compact">{compactStatus}</span>
            </div>
            {imageSize && <button className="button button-small" type="button" onClick={setFit} disabled={!imageSize}>{t('Fit view')}</button>}
            {imageSize && <button className={`tool-button ${processingOpen ? 'is-active' : ''}`} type="button" title={t(calibration || measurements.length ? 'Crop image' : 'Crop and resample before calibration')} aria-label={t(calibration || measurements.length ? 'Crop image' : 'Crop and resample')} aria-pressed={processingOpen} disabled={cropBusy || detecting || matchingBusy || selectingReference} onClick={() => { if (processingOpen) { setProcessingOpen(false); setMobilePanel(null) } else openCrop() }}><Crop size={17} /></button>}
          </div>
          {selectingReference && <div className="mobile-reference-prompt" role="status"><span>{t('Click a representative spore on the image. You can refine the box before accepting it.')}</span></div>}
          {(detecting || matchingBusy) && <div className="detection-progress" role="group" aria-label={t('Detection progress')}>
            <span className="activity-spinner" aria-hidden="true" />
            <span role="status">{t(matchingBusy ? sporeReference?.features ? 'Searching the image for matching spores…' : 'Analysing reference spore…' : 'Detecting…')}</span>
            {(selectingReference || matchingBusy) && <button className="button button-small detection-cancel" type="button" onClick={cancelAutoDetect}>{t('Cancel')}</button>}
          </div>}
          {calibration && boxMeasurements.length > 0 && <section className="spore-title-bar" aria-label={t('Mycological spore summary')}>
            <div className="summary-heading"><span className="eyebrow">{t(summaryMethodLabels[summarySettings.method])}</span><button className="tool-button" type="button" title={t('Configure mycological summary')} aria-label={t('Configure mycological summary')} onClick={() => setSummarySettingsOpen(true)}><Settings2 size={16} /></button></div>
            <div className="spore-summary-body">
              <strong><SummaryText text={mycologicalTitle} /></strong>
              {summaryOutlinePoints && <div className="summary-outline" title={t('Spore shape based on accepted measurements')}>
                <svg viewBox="0 0 100 60" role="img" aria-label={t('Spore shape based on accepted measurements')}>
                  <polyline points={summaryOutlinePoints} />
                </svg>
                <span>{t('Last outline')}</span>
              </div>}
              {!summaryOutlinePoints && (summaryOutlinePending || currentOutlineStatus === 'error') &&
                <div className="summary-outline" role="status">{t(summaryOutlinePending ? 'Updating spore shape…' : 'Could not update spore shape')}</div>}
              {!summaryOutlinePoints && !summaryOutlinePending && currentOutlineStatus === 'unavailable' &&
                <div className="summary-outline summary-outline-empty" aria-hidden="true" />}
            </div>
          </section>}
          <div className={`canvas-wrap ${!imageSize ? 'is-empty' : ''}`} ref={viewRef}>
            {imageUrl ? (
              <canvas
                ref={canvasRef}
                aria-label={t('Image measurement canvas')}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={finishCanvasPointer}
                onPointerCancel={(event) => { touchPointersRef.current.delete(event.pointerId); pinchRef.current = null; calibrationTapRef.current = null; measurementGestureRef.current = null; calibrationHandleRef.current = null; setDragOrigin(null); setManualStart(null); setManualDraft(null) }}
                onWheel={onWheel}
                className={`measurement-canvas cursor-${tool}`}
              />
            ) : (
              <button className="empty-state" type="button" onClick={() => fileInputRef.current?.click()}>
                <span className="empty-target" aria-hidden="true"><i /></span>
                <strong>{t("Let's measure some spores")}</strong>
                <span>{pendingImport ? t('Open {imageName} to restore its measurements', { imageName: pendingImport.imageName }) : t('Open a microscope image to start measuring')}</span>
                <span className="button button-primary">{t('Choose image')}</span>
                <span className="supported-types">TIFF · PNG · JPEG · WEBP</span>
              </button>
            )}
            {processingOpen && imageSize && cropViewTransform && <div className="crop-workspace-overlay" onPointerDown={cropPointerDown} onPointerMove={cropPointerMove} onPointerUp={(event) => { if (cropDragRef.current?.pointerId === event.pointerId) cropDragRef.current = null }} onPointerCancel={() => { cropDragRef.current = null }} onLostPointerCapture={() => { cropDragRef.current = null }}>
              <div className="crop-outline" style={{ left: cropViewTransform.left + crop.x * cropViewTransform.scale, top: cropViewTransform.top + crop.y * cropViewTransform.scale, width: crop.width * cropViewTransform.scale, height: crop.height * cropViewTransform.scale }}>
                {(Object.keys(cropHandleLabels) as CropHandle[]).map((handle) => <button key={handle} className={handle === 'move' ? 'crop-move' : `crop-handle crop-handle-${handle}`} type="button" data-crop-handle={handle} aria-label={t(cropHandleLabels[handle])} title={t(cropHandleLabels[handle])} disabled={cropBusy} onKeyDown={(event) => {
                  if (cropBusy) return
                  const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
                  const direction = directions[event.key]
                  if (!direction) return
                  event.preventDefault()
                  const step = event.shiftKey ? 10 : 1
                  setCrop(constrainCropToBounds(adjustImageCrop(crop, handle, direction[0] * step, direction[1] * step, imageSize.x, imageSize.y), measurementBounds, imageSize.x, imageSize.y, handle === 'move'))
                }}>{handle === 'move' && <Move size={20} aria-hidden="true" />}</button>)}
              </div>
            </div>}
            {calibrationDraft && calibrationLocked && distance(calibrationDraft.start, calibrationDraft.end) > 0 && (
              <form className="calibration-popover" onSubmit={saveCalibration}>
                {!calibrationEntering ? (
                  <div className="calibration-adjust">
                    <span>{t('Tap near an end to move it, or zoom and drag')}</span>
                    <button className="button button-primary" type="button" onClick={() => setCalibrationEntering(true)}>{t('Enter distance')}</button>
                  </div>
                ) : (<>
                <label htmlFor="known-length">{t('Known distance')} <button className="text-button" type="button" onClick={() => setCalibrationEntering(false)}>{t('Adjust points')}</button></label>
                <div className="calibration-fields">
                  <input ref={calibrationLengthInputRef} id="known-length" type="number" min="0" step="any" value={knownLength} onChange={(event) => setKnownLength(event.target.value)} autoFocus={window.matchMedia('(pointer: fine)').matches} required />
                  <select value={calibrationUnit} onChange={(event) => setCalibrationUnit(event.target.value as Unit)} aria-label={t('Distance unit')}>
                    {units.map((unit) => <option key={unit}>{unit}</option>)}
                  </select>
                  <button className="button button-primary" type="submit">{t('Set scale')}</button>
                </div>
                </>)}
              </form>
            )}
          </div>
          <footer className="image-footer">
            <span>{imageSize ? `${imageSize.x} × ${imageSize.y} px` : t('No image loaded')}</span>
            <span className="footer-separator">/</span>
            <span>{calibration ? scaleText : t('Not calibrated')}</span>
            <span className="footer-spacer" />
            <span>{t(tool === 'measure' ? 'Measure object' : tool === 'calibrate' ? 'Click two points on a known length' : tool === 'select' ? 'Click a box to edit its measurement' : 'Drag to move image')}</span>
            {storageStatus && <span className="mobile-storage-status" role="status">{t(storageStatus)}</span>}
          </footer>
          {showMobileDetectionResults && <section className="mobile-detection-actions" aria-label={t('Detection results')}>
            <div className="mobile-detection-heading">
              <div>
                <h2>{t('Detection results')}</h2>
                <p role="status">{t('{count} matches', { count: directSplitMatchCount })} <span aria-hidden="true">·</span> {t('{count} tentative', { count: tentativeMatchCount })}{sporeReference?.source === 'manual' && <> <span aria-hidden="true">·</span> {t('Reference included')}</>}</p>
              </div>
              <button className="close-detection-flow" type="button" title={t('Close detection results')} aria-label={t('Close detection results')} onClick={closeMobileDetectionResults}><span aria-hidden="true">×</span></button>
            </div>
            {tentativeMatchCount > 0 && tentativeRecoveryControl}
            {mobileDetectionStage !== 'default' && <p className="mobile-detection-hint">{t(mobileDetectionStage === 'multi' ? 'The next search uses slower multi-pipeline matching' : 'No new spores found with either detector · change measurements or rejections to search again')}</p>}
            <div className="mobile-detection-buttons">
              {reviewDetectionsButton('button button-primary')}
              <button className="button" type="button" disabled={!imageSize || detecting || matchingBusy || mobileDetectionStage === 'exhausted'} onClick={startAutoDetect}>{t(mobileDetectionStage === 'multi' ? 'Search again (slower)' : 'Search again')}</button>
            </div>
            {rejectionControls}
          </section>}
        </div>

        <aside id="measure-panel" className="measure-panel" data-mobile-panel={mobilePanel ?? ''} data-desktop-panel={desktopPanel ?? ''} onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          if (window.matchMedia('(max-width: 560px)').matches && mobilePanel) {
            closeMobilePanel()
          } else if (desktopPanel) {
            document.querySelector<HTMLButtonElement>(`.sidebar-workflow [data-panel="${desktopPanel}"]`)?.focus()
            setDesktopPanel(null)
          }
        }}>
          <div className="panel-heading">
            <div>
              <span className="eyebrow">{t('ANALYSIS')}</span>
              <h1 className={`desktop-panel-title ${panelTitle === 'Measurements' ? 'measurements-heading' : ''}`}>{t(panelTitle)}</h1>
              <h1 className="mobile-panel-title">{t(mobilePanel === 'crop' ? panelTitle : mobilePanel === 'scale' ? 'Image scale' : mobilePanel === 'detection' ? 'Detection settings' : mobilePanel === 'measurements' ? 'Measurements' : 'Results')}</h1>
            </div>
            {measurements.length > 0 && <span className="count-badge">{measurements.length.toString().padStart(2, '0')}</span>}
            <button className="tool-button mobile-panel-close" type="button" aria-label={t('Close panel')} onClick={closeMobilePanel}><X size={18} /></button>
          </div>

          {processingOpen && imageRef.current ? <ImageProcessingPanel image={imageRef.current} crop={crop} onCropChange={setCrop} reduction={reduction} onReductionChange={setReduction} measurementBounds={measurementBounds} preserveScale={!!calibration || measurements.length > 0} hasReference={!!sporeReference} onApply={processImage} onClose={() => { setProcessingOpen(false); setMobilePanel(null) }} t={t} /> : <>
          {(imageSize || imageBlob || setSnapshots.length > 0) && <nav className="sidebar-workflow" aria-label={t('Workflow')}>
            {imageSize && <button ref={scaleToggleRef} type="button" data-panel="scale" aria-controls="image-scale-section" aria-expanded={desktopPanel === 'scale'} onClick={() => setDesktopPanel((panel) => panel === 'scale' ? null : 'scale')}>
              {t('Image scale')}
              {autoCalibrationActive && activeCalibrationPresetName && <span className="default-calibration-badge" title={activeCalibrationPresetName}>{activeCalibrationPresetName}</span>}
            </button>}
            {(imageBlob || setSnapshots.length > 0) && <button type="button" data-panel="results" aria-controls="sidebar-results" aria-expanded={desktopPanel === 'results'} onClick={() => setDesktopPanel((panel) => panel === 'results' ? null : 'results')}>{t('Results')}</button>}
          </nav>}
          {imageSize && <section id="image-scale-section" className="scale-section" data-mobile-group="scale">
            <div className="section-title scale-summary">
              <span>{t('Image scale')}</span>
              {calibration ? <>
                <span className="scale-summary-value">{scaleText}</span>
              </> : <button className="text-button" type="button" onClick={startCalibration}>{t('Calibrate')}</button>}
            </div>
            {autoCalibrationActive && activeCalibrationPresetName && calibration && <div className="default-calibration-notice" role="status">
              <strong>{t('Default calibration applied')}</strong>
              <span>{activeCalibrationPresetName} · {scaleText}</span>
            </div>}
            <div id="image-scale-settings">
            {calibration ? <button className="text-button scale-calibrate" type="button" onClick={startCalibration}>{t('Calibrate')}</button> : <>
            <div className="scale-readout">
              <span className="scale-symbol" aria-hidden="true">↔</span>
              <span>{scaleText}</span>
              <span className="scale-state">{t('UNSET')}</span>
            </div>
            <p className="scale-note">{t('Set a scale to convert pixels into real units.')}</p>
            </>}
            <div className="calibration-presets">
              <select aria-label={t('Calibration preset')} value={selectedCalibrationPresetId} disabled={calibrationPresetBusy || !savedCalibrationPresets.length} onChange={(event) => {
                const presetId = event.target.value
                setSelectedCalibrationPresetId(presetId)
                if (presetId) applyCalibrationPreset(presetId)
                else setCalibrationPresetName('')
              }}>
                <option value="">{t(savedCalibrationPresets.length ? 'Choose preset' : 'No saved presets')}</option>
                {savedCalibrationPresets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
              </select>
              <div className="calibration-preset-name-row">
                <input aria-label={t('Preset name')} placeholder={t('Preset name')} value={calibrationPresetName} maxLength={100} disabled={calibrationPresetBusy} onChange={(event) => setCalibrationPresetName(event.target.value)} />
                <button className="button button-small" type="button" disabled={calibrationPresetBusy || !calibration || !calibrationPresetName.trim()} onClick={() => persistCalibrationPreset(selectedCalibrationPresetId || crypto.randomUUID(), calibrationPresetName)}><Save size={14} />{t('Save preset')}</button>
              </div>
              {selectedCalibrationPresetId && <div className="calibration-preset-actions">
                <button className="text-button" type="button" disabled={calibrationPresetBusy || !calibrationPresetName.trim()} onClick={() => persistCalibrationPreset(selectedCalibrationPresetId, calibrationPresetName, true)}>{t('Rename')}</button>
                <button className="tool-button" type="button" title={t('Delete preset')} aria-label={t('Delete preset')} disabled={calibrationPresetBusy} onClick={() => {
                  const presetId = selectedCalibrationPresetId
                  setCalibrationPresetBusy(true)
                  setCalibrationPresetError('')
                  void deleteCalibrationPreset(presetId).then(() => {
                    setSavedCalibrationPresets((current) => current.filter((entry) => entry.id !== presetId))
                    if (autoCalibrationPreset?.id === presetId) {
                      setAutoCalibrationPreset(null)
                      setAutoCalibrationActive(false)
                    }
                    setSelectedCalibrationPresetId('')
                    setCalibrationPresetName('')
                    setStatus('Calibration preset deleted')
                  }).catch(() => setCalibrationPresetError('Could not delete calibration preset')).finally(() => setCalibrationPresetBusy(false))
                }}><Trash2 size={15} /></button>
              </div>}
              {selectedCalibrationPresetId && calibration && <label className="calibration-auto-apply">
                <input
                  type="checkbox"
                  checked={autoCalibrationPreset?.id === selectedCalibrationPresetId}
                  disabled={calibrationPresetBusy}
                  onChange={(event) => {
                    if (event.target.checked) {
                      setAutoCalibrationPreset({
                        id: selectedCalibrationPresetId,
                        name: calibrationPresetName,
                        calibration,
                      })
                      setAutoCalibrationActive(true)
                    } else if (autoCalibrationPreset?.id === selectedCalibrationPresetId) {
                      setAutoCalibrationPreset(null)
                      setAutoCalibrationActive(false)
                    }
                  }}
                />
                <span>{t('Automatically apply this preset to new images')}</span>
              </label>}
              {calibrationPresetError && <p className="calibration-preset-error" role="alert">{t(calibrationPresetError)}</p>}
            </div>
            </div>
          </section>}

          {calibration && <section className="detection-settings" data-mobile-group="detection" aria-labelledby="detection-settings-title">
            <button className="button button-primary auto-detect-button" type="button" disabled={!imageSize || detecting || selectingReference || matchingBusy || isMobile && mobileDetectionStage === 'exhausted'} onClick={startAutoDetect}>
              {(detecting || matchingBusy) && <span className="activity-spinner" aria-hidden="true" />}
              {t(detecting || matchingBusy ? 'Detecting…' : 'Auto-detect')}
            </button>
            <div className="section-title">
              <span id="detection-settings-title">{t('Detection settings')}</span>
              <button ref={previewButtonRef} className="text-button detection-preview-open" type="button" disabled={!imageSize || detecting} onClick={() => setPreviewOpen(true)}>{t('Detection preview')}</button>
            </div>
            <p className="auto-detect-profile-hint">{boxMeasurements.length >= LEARNED_REFERENCE_MINIMUM
              ? t(boxMeasurements.length === 1 ? 'Uses a profile from one reviewed measurement.' : 'Uses a learned profile from {count} reviewed measurements.', { count: boxMeasurements.length })
              : t('Measure a spore to create a profile, or select a reference manually.')}</p>
            {rejectionControls}
            {boxMeasurements.length >= LEARNED_REFERENCE_MINIMUM && !selectingReference && <label className="multi-pipeline-control learned-multi-pipeline-control">
              <input type="checkbox" checked={!!matchingSettings.multiPipeline} onChange={(event) => setMatchingSettings((current) => ({ ...current, multiPipeline: event.target.checked }))} />
              <span>{t('Multi-pipeline matching (slower)')}</span>
            </label>}
            {selectingReference && <div className="auto-detect-step" role="group" aria-label={t('Auto-detect')}>
              <div className="auto-detect-step-content">
                <span role="status">{t('Click a representative spore on the image. You can refine the box before accepting it.')}</span>
                <label className="multi-pipeline-control desktop-multi-pipeline-control">
                  <input type="checkbox" checked={!!matchingSettings.multiPipeline} onChange={(event) => setMatchingSettings((current) => ({ ...current, multiPipeline: event.target.checked }))} />
                  <span>{t('Multi-pipeline matching (slower)')}</span>
                </label>
              </div>
              <button className="close-detection-flow" type="button" title={t('Cancel')} aria-label={t('Cancel')} onClick={cancelAutoDetect}><span aria-hidden="true">×</span></button>
            </div>}
            {sporeReference && !selectingReference && <div className="auto-detect-reference" aria-busy={matchingBusy}>
              <button className="close-detection-flow" type="button" title={t('Clear reference')} aria-label={t('Clear reference')} onClick={discardAutoDetect}><span aria-hidden="true">×</span></button>
              <i aria-hidden="true" />
              <span>{t(sporeReference.source === 'learned' ? 'Learned spore profile' : 'Reference spore')}</span>
              <strong>{formatLength(sporeReference.rect.width / calibration.pixelsPerUnit)} × {formatLength(sporeReference.rect.height / calibration.pixelsPerUnit)} {calibration.unit} · Q {(sporeReference.rect.width / sporeReference.rect.height).toFixed(2)}</strong>
              {sporeReference.features && <small>{t('Area {area} {unit}²', { area: formatLength(sporeReference.features.area / calibration.pixelsPerUnit ** 2), unit: calibration.unit })}</small>}
              {sporeReference.source === 'learned' && <small>{t(sporeReference.sampleRects?.length === 1 ? 'Profile built from one reviewed measurement' : 'Profile built from {count} reviewed measurements', { count: sporeReference.sampleRects?.length ?? 0 })}</small>}
              {matchingBusy && <div className="matching-progress" role="group" aria-label={t('Detection progress')}>
                <span className="activity-spinner" aria-hidden="true" />
                <span role="status">{t(sporeReference.features ? 'Searching the image for matching spores…' : 'Analysing…')}</span>
                <button className="button button-small detection-cancel" type="button" onClick={cancelAutoDetect}>{t('Cancel')}</button>
              </div>}
              {sporeReference.features && <svg className="reference-histogram" viewBox="0 0 255 40" preserveAspectRatio="none" role="img" aria-label={t('Reference grayscale histogram')}>
                <polyline points={sporeReference.features.histogram.map((value, bin, all) => `${bin},${40 - value / Math.max(...all) * 38}`).join(' ')} />
              </svg>}
              {profileOverlay && <div className="learned-outline-overlay">
                <svg viewBox="0 0 100 60" role="img" aria-label={t('Consensus outline and median measurement box')}>
                  <line x1="50" y1="4" x2="50" y2="56" aria-hidden="true" />
                  <line x1="4" y1="30" x2="96" y2="30" aria-hidden="true" />
                  <rect x={50 - profileOverlay.width / 2} y={30 - profileOverlay.height / 2} width={profileOverlay.width} height={profileOverlay.height} />
                  <polyline points={profileOverlay.points} />
                </svg>
                <span>{t('Aligned profile overlay')}</span>
              </div>}
              {sporeReference.features && !(sporeReference.features.sampleOutlines ?? [sporeReference.features.outline]).some((outline) => outline.length >= 3)
                && <small>{t('No reliable outer outline found; shape matching is unavailable.')}</small>}
              {expertMode && <fieldset className="matching-controls">
                <legend>{t('Outline matching')}</legend>
                <label className="detection-field">
                  <span>{t('Smoothing')}<output>{matchingSettings.smoothing}%</output></span>
                  <input aria-label={t('Smoothing')} type="range" min="0" max="8" step="0.5" value={matchingSettings.smoothing} onChange={(event) => setMatchingSettings((current) => ({ ...current, smoothing: Number(event.target.value) }))} />
                </label>
                <label className="detection-field">
                  <span>{t('Boundary sensitivity')}<output>{matchingSettings.sensitivity}/10</output></span>
                  <input aria-label={t('Boundary sensitivity')} type="range" min="1" max="10" step="1" value={matchingSettings.sensitivity} onChange={(event) => setMatchingSettings((current) => ({ ...current, sensitivity: Number(event.target.value) }))} />
                </label>
                <label className="detection-field" title={t('Allowed body-area difference from the reference')}>
                  <span>{t('Size tolerance')}<output>{matchingSettings.sizeTolerance}%</output></span>
                  <input aria-label={t('Size tolerance')} type="range" min="5" max="60" step="5" value={matchingSettings.sizeTolerance} onChange={(event) => setMatchingSettings((current) => ({ ...current, sizeTolerance: Number(event.target.value) }))} />
                </label>
                <div className="matching-options">
                  <label><input type="checkbox" checked={!!matchingSettings.relativeContrast} onChange={(event) => setMatchingSettings((current) => ({ ...current, relativeContrast: event.target.checked }))} />{t('Contrast-relative matching')}</label>
                  <label><input type="checkbox" checked={!!matchingSettings.recoverIncompleteRims} onChange={(event) => setMatchingSettings((current) => ({ ...current, recoverIncompleteRims: event.target.checked }))} />{t('Recover incomplete rims')}</label>
                  <label><input type="checkbox" checked={!!matchingSettings.completeFromShape} onChange={(event) => setMatchingSettings((current) => ({ ...current, completeFromShape: event.target.checked }))} />{t('Complete outlines from profile shape')}</label>
                  {boxMeasurements.length < LEARNED_REFERENCE_MINIMUM && <label className="desktop-multi-pipeline-control"><input type="checkbox" checked={!!matchingSettings.multiPipeline} onChange={(event) => setMatchingSettings((current) => ({ ...current, multiPipeline: event.target.checked }))} />{t('Multi-pipeline matching (slower)')}</label>}
                </div>
                {matchingSettings.multiPipeline && <label className="detection-field">
                  <span>{t('Minimum votes')}<output>{matchingSettings.minVotes ?? 2}/4</output></span>
                  <input aria-label={t('Minimum votes')} type="range" min="1" max="4" step="1" value={matchingSettings.minVotes ?? 2} onChange={(event) => setMatchingSettings((current) => ({ ...current, minVotes: Number(event.target.value) }))} />
                  <small>{t('Tentative recoveries may use fewer votes')}</small>
                </label>}
                <div className="matching-actions">
                  <label><input type="checkbox" checked={showRejectedOutlines} onChange={(event) => setShowRejectedOutlines(event.target.checked)} />{t('Show rejected outlines')}</label>
                  <button className="icon-button" type="button" title={t('Reset matching settings')} aria-label={t('Reset matching settings')} onClick={() => { setMatchingSettings({ ...DEFAULT_MATCHING_SETTINGS }); setShowRejectedOutlines(false) }}><RotateCcw size={16} aria-hidden="true" /></button>
                </div>
              </fieldset>}
              {sporeReference.matches && <ul className="spore-match-summary">
                <li><i className="is-direct" aria-hidden="true" />{t('Direct matches')}<strong>{sporeReference.matches.matches.filter((match) => match.source === 'direct' && !match.recovery).length} / {sporeReference.matches.directCandidates}</strong></li>
                <li><i className="is-watershed" aria-hidden="true" />{t('Split from clusters')}<strong>{sporeReference.matches.matches.filter((match) => match.source === 'watershed' && !match.recovery).length} · {t('{count} clusters', { count: sporeReference.matches.clusterCandidates })}</strong></li>
                {(matchingSettings.relativeContrast || matchingSettings.recoverIncompleteRims || matchingSettings.completeFromShape) && <li><i className="is-tentative" aria-hidden="true" />{t('Tentative recoveries')}<strong>{sporeReference.matches.matches.filter((match) => match.recovery).length}</strong></li>}
              </ul>}
              {expertMode && matchingDiagnostics && <details className="matching-diagnostics">
                <summary>{t('Pipeline diagnostics')}</summary>
                <p>{t('Votes count pipelines passing all checks, not confidence. Rejections count attempts, including split segments. Rim recoveries are separate.')}</p>
                <p>{t('Minimum votes')}: {matchingDiagnostics.minVotes}</p>
                <dl>
                  {[1, 2, 3, 4].map((votes) => <div key={votes}>
                    <dt>{t('Votes: {count}', { count: votes })}</dt>
                    <dd>{matchingDiagnostics.groups.filter((group) => group.pipelines.length === votes).length}</dd>
                  </div>)}
                  <div><dt>{t('Rejected by voting')}</dt><dd>{matchingDiagnostics.groups.filter((group) => group.outcome === 'rejected').length}</dd></div>
                  <div><dt>{t('Tentative despite low votes')}</dt><dd>{matchingDiagnostics.groups.filter((group) => group.outcome === 'tentative').length}</dd></div>
                </dl>
                {matchingDiagnostics.pipelines.map((pipeline) => <section key={pipeline.name}>
                  <strong>{t(pipeline.name)}</strong>
                  <dl>
                    <div><dt>{t('Generated outlines')}</dt><dd>{pipeline.generated}</dd></div>
                    <div><dt>{t('Voting groups')}</dt><dd>{pipeline.votingGroups}</dd></div>
                    <div><dt>{t('Rejected: image boundary')}</dt><dd>{pipeline.frameRejected}</dd></div>
                    <div><dt>{t('Rejected: area')}</dt><dd>{pipeline.areaRejected}</dd></div>
                    <div><dt>{t('Rejected: geometry or reference overlap')}</dt><dd>{pipeline.geometryRejected}</dd></div>
                    <div><dt>{t('Rejected: appearance')}</dt><dd>{pipeline.appearanceRejected}</dd></div>
                    <div><dt>{t('Rejected: aspect ratio')}</dt><dd>{pipeline.shapeRejected}</dd></div>
                    <div><dt>{t('Rejected: splitting')}</dt><dd>{pipeline.splitRejected}</dd></div>
                  </dl>
                </section>)}
              </details>}
              <div className="detection-export-controls">
                {detectionMatchSummary}
                {tentativeRecoveryControl}
                <div className="detection-export-actions">
                  {reviewDetectionsButton()}
                  <button className="button" type="button" disabled={matchingBusy || recordingDetections || !exportableDetections.length} onClick={exportDetectedSpores}><Download size={16} aria-hidden="true" />{t('Export detections CSV')}</button>
                </div>
              </div>
            </div>}
            <label className="expert-mode-toggle">
              <input type="checkbox" checked={expertMode} onChange={(event) => setExpertMode(event.target.checked)} />
              {t('Expert mode')}
            </label>
            {expertMode && <div className="expert-settings">
              <label className="detection-field">
                <span>{t('Detection sensitivity')} <strong>{detectionSensitivity}/12</strong></span>
                <input type="range" min="1" max="12" value={detectionSensitivity} disabled={!calibration || detecting} onChange={(event) => setDetectionSensitivity(Number(event.target.value))} />
              </label>
              <div className="sensitivity-endpoints"><span>{t('Strong contrast only')}</span><span>{t('Include weak contrast')}</span></div>
              <label className="detection-unit-field">
                <span>{t('Size unit')}</span>
                <select value={detectionUnit} disabled={!calibration || detecting} onChange={(event) => changeDetectionUnit(event.target.value as Unit)}>
                  {units.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                </select>
              </label>
              <div className="detection-area-limits">
                <label className="detection-field">
                  <span>{t('Minimum dimensions')}</span>
                  <div className="detection-dimensions">
                    <input aria-label={t('Minimum width')} type="number" min="1" step="1" value={minimumWidth} disabled={!calibration || detecting} required onChange={(event) => setMinimumWidth(event.target.value)} onBlur={() => { if (minimumWidth.trim() !== '' && Number.isFinite(Number(minimumWidth))) setMinimumWidth(formatDetectionDimension(Number(minimumWidth))) }} />
                    <span aria-hidden="true">×</span>
                    <input aria-label={t('Minimum height')} type="number" min="1" step="1" value={minimumHeight} disabled={!calibration || detecting} required onChange={(event) => setMinimumHeight(event.target.value)} onBlur={() => { if (minimumHeight.trim() !== '' && Number.isFinite(Number(minimumHeight))) setMinimumHeight(formatDetectionDimension(Number(minimumHeight))) }} />
                  </div>
                </label>
                <label className="detection-field">
                  <span>{t('Maximum dimensions')}</span>
                  <div className="detection-dimensions">
                    <input aria-label={t('Maximum width')} type="number" min="1" step="1" value={maximumWidth} disabled={!calibration || detecting} required onChange={(event) => setMaximumWidth(event.target.value)} onBlur={() => { if (maximumWidth.trim() !== '' && Number.isFinite(Number(maximumWidth))) setMaximumWidth(formatDetectionDimension(Number(maximumWidth))) }} />
                    <span aria-hidden="true">×</span>
                    <input aria-label={t('Maximum height')} type="number" min="1" step="1" value={maximumHeight} disabled={!calibration || detecting} required onChange={(event) => setMaximumHeight(event.target.value)} onBlur={() => { if (maximumHeight.trim() !== '' && Number.isFinite(Number(maximumHeight))) setMaximumHeight(formatDetectionDimension(Number(maximumHeight))) }} />
                  </div>
                </label>
              </div>
              {calibration && !detectionLimitsValid && <p className="detection-settings-error" role="alert">{t('Dimensions must be positive; maximum area must be at least minimum.')}</p>}
            </div>}
          </section>}

          {(calibration || measurements.length > 0) && <section className="results-section" data-mobile-group="measurements">
            <div className="section-title"><span>{t('Measurements')}</span>{calibration && measurements.length > 0 && <button className="text-button" type="button" onClick={exportRawCsv} title={t('Length and width values only')}>{t('Export CSV')}</button>}</div>
            {measurements.length ? (
              <>
                <div className="measurement-list-toolbar">
                  <label>
                    <span>{t('Sort by mean')}</span>
                    <select aria-label={t('Sort by mean')} value={measurementSortKey} onChange={(event) => {
                      const key = event.currentTarget.value
                      if (key === 'length' || key === 'width' || key === 'q') setMeasurementSortKey(key)
                    }}>
                      <option value="length">{t('Length')}</option>
                      <option value="width">{t('Width')}</option>
                      <option value="q">Q</option>
                    </select>
                  </label>
                  <button
                    className="tool-button measurement-sort-direction"
                    type="button"
                    title={t(measurementSortClosestFirst ? 'Sort furthest from mean first' : 'Sort closest to mean first')}
                    aria-label={t(measurementSortClosestFirst ? 'Sort furthest from mean first' : 'Sort closest to mean first')}
                    onClick={() => setMeasurementSortClosestFirst((closestFirst) => !closestFirst)}
                  >
                    {measurementSortClosestFirst ? <ArrowDown size={16} aria-hidden="true" /> : <ArrowUp size={16} aria-hidden="true" />}
                  </button>
                </div>
                <div className="measurement-list-scroll" role="region" aria-label={t('Measurement list')} tabIndex={0}>
                  <ol className="measurement-list">
                    {orderedMeasurements.map((measurement) => {
                    const box = measurement.kind === 'box' ? longAxisFirst(measurement.rect) : null
                    const q = box ? box.width / box.height : null
                    return (
                      <li className="measurement-row" key={measurement.id}>
                        <button className="measurement-open" type="button" disabled={!calibration} onClick={() => openMeasurementEditor(measurement)} aria-label={t('Edit {name}', { name: measurement.name })}>
                          <span className="measurement-index">{measurement.name}</span>
                          <span className="measurement-detail">
                            <strong>{measurement.kind === 'distance'
                              ? calibration ? formatLength(measurement.pixels / calibration.pixelsPerUnit) : measurement.pixels.toFixed(1)
                              : calibration ? `${formatLength(box!.width / calibration.pixelsPerUnit)} × ${formatLength(box!.height / calibration.pixelsPerUnit)}` : `${box!.width.toFixed(0)} × ${box!.height.toFixed(0)}`}</strong>
                            <small>{measurement.kind === 'distance'
                              ? `${calibration?.unit ?? 'px'} · ${measurement.pixels.toFixed(1)} px`
                              : `L × W ${calibration?.unit ?? 'px'} · ${box!.width.toFixed(0)} × ${box!.height.toFixed(0)} px · Q ${q?.toFixed(2)}`}</small>
                          </span>
                        </button>
                        <button className="remove-button" type="button" disabled={!calibration} title={t('Remove {name}', { name: measurement.name })} aria-label={t('Remove {name}', { name: measurement.name })} onClick={() => setMeasurements((items) => items.filter((item) => item.id !== measurement.id))}>×</button>
                      </li>
                    )
                  })}
                  </ol>
                </div>
              </>
            ) : (
              <div className="no-results"><span className="no-results-mark" aria-hidden="true">＋</span><span>{t('No measurements yet')}</span></div>
            )}
          </section>}

          <div id="sidebar-results" className="sidebar-results">
          <div className="results-content">
          {calibration && boxMeasurements.length > 0 && <section className="overview-section" data-mobile-group="results" aria-labelledby="overview-title">
            <div className="section-title"><span id="overview-title">{t('Spore overview')}</span><span className="overview-n">N = {boxMeasurements.length}</span></div>
            <div className="overview-table" role="table" aria-label={t('Spore size and Q summary')}>
              <div className="overview-row overview-header" role="row"><span role="columnheader">{t('Metric')}</span><span role="columnheader">{t('Mean ± SD')}</span><span role="columnheader">D1–D9</span></div>
              <div className="overview-row" role="row"><span role="rowheader">{t('Length')}</span><span role="cell">{formatSummary(lengthStats, measurementUnit)}</span><span role="cell">{formatDeciles(lengthStats, measurementUnit)}</span></div>
              <div className="overview-row" role="row"><span role="rowheader">{t('Width')}</span><span role="cell">{formatSummary(widthStats, measurementUnit)}</span><span role="cell">{formatDeciles(widthStats, measurementUnit)}</span></div>
              <div className="overview-row" role="row"><span role="rowheader">Q</span><span role="cell">{formatSummary(qStats, '')}</span><span role="cell">{formatDeciles(qStats, '')}</span></div>
            </div>
            <p className="overview-note">{t('Q = length ÷ width. SD uses n−1; D1–D9 are interpolated 10th–90th percentiles, with observed extremes in parentheses.')}</p>
          </section>}

          {(setSnapshots.length > 0 || (calibration && measurements.length > 0)) && <section className="overview-section measurement-set-section" data-mobile-group="results" aria-labelledby="measurement-set-title">
            <div className="section-title"><span id="measurement-set-title">{t('Measurement set')}</span><div className="set-header-actions"><span className="overview-n">{t('{count} images · N = {total}', { count: measurementSet.length, total: setBoxes.length })}</span><button className="tool-button" type="button" title={t('Close image and set')} aria-label={t('Close image and set')} onClick={closeCurrentWork}><X size={16} /></button></div></div>
            <div className="set-name-field"><input aria-label={t('Set name')} placeholder={t('Set name')} value={setName} onChange={(event) => setSetName(event.target.value)} /><button className="tool-button" type="button" title={t('New set')} aria-label={t('New set')} onClick={newSet}><Plus size={17} /></button></div>
            {calibration && measurements.length > 0 && <button className="button set-save-button" type="button" onClick={saveImageToSet} disabled={summaryOutlinePending}>
              <span aria-hidden="true">{currentImageInSet ? '↻' : '+'}</span> {t(currentImageInSet ? 'Update image in set' : 'Add image to set')}
            </button>}
            {!setSnapshots.length && attachmentError && <p className="attachment-error" role="alert">{t(attachmentError)}</p>}
            {measurementSet.length > 0 && <>
              <ul className="set-image-list" aria-label={t('Images in measurement set')}>
                {measurementSet.map((image) => (
                  <li key={image.id}>
                    <button className="set-image-detail set-image-open" type="button" onClick={() => { const record = setSnapshots.find((entry) => entry.id === image.id); if (record) openStoredImageRecord(record) }}><strong title={image.imageName}>{image.imageName}</strong><small>{t('{count} measurements · {pixelsPerUnit} px/{unit}{currentImage}', { count: image.measurements.length, pixelsPerUnit: image.calibration.pixelsPerUnit.toFixed(2), unit: image.calibration.unit, currentImage: image.id === imageId ? t('current image') : '' })}</small></button>
                    <button className="remove-button" type="button" title={setSnapshots.length === 1 ? t('Open project cannot be deleted. Open another project first.') : t('Remove {imageName} from set', { imageName: image.imageName })} aria-label={setSnapshots.length === 1 ? t('Open project cannot be deleted. Open another project first.') : t('Remove {imageName} from set', { imageName: image.imageName })} disabled={setSnapshots.length === 1} onClick={() => removeSetImage(image.id)}>×</button>
                  </li>
                ))}
              </ul>
              <SetAttachments attachments={setAttachments} totalBytes={setFileBytes} estimate={storageEstimate} estimateUnavailable={storageEstimateUnavailable} warning={attachmentWarning} error={attachmentError} saveError={setSaveError} onAdd={addSetAttachments} onRemove={(id) => { setSetAttachments((current) => current.filter((entry) => entry.id !== id)); setAttachmentError(''); setAttachmentQuotaWarning('') }} t={t} />
              <label className="detection-field"><span>{t('Set unit')}</span><select value={setUnit} onChange={(event) => setSetUnit(event.target.value as Unit)}>{units.map((unit) => <option key={unit}>{unit}</option>)}</select></label>
              <div className="overview-table" role="table" aria-label={t('Measurement set size and Q summary')}>
                <div className="overview-row overview-header" role="row"><span role="columnheader">{t('Metric')}</span><span role="columnheader">{t('Mean ± SD')}</span><span role="columnheader">D1–D9</span></div>
                <div className="overview-row" role="row"><span role="rowheader">{t('Length')}</span><span role="cell">{formatSummary(setLengthStats, setUnit)}</span><span role="cell">{formatDeciles(setLengthStats, setUnit)}</span></div>
                <div className="overview-row" role="row"><span role="rowheader">{t('Width')}</span><span role="cell">{formatSummary(setWidthStats, setUnit)}</span><span role="cell">{formatDeciles(setWidthStats, setUnit)}</span></div>
                <div className="overview-row" role="row"><span role="rowheader">Q</span><span role="cell">{formatSummary(setQStats, '')}</span><span role="cell">{formatDeciles(setQStats, '')}</span></div>
              </div>
              {setBoxes.length > 0 && <div className="set-summary"><div className="summary-heading"><span className="eyebrow">{t(summaryMethodLabels[summarySettings.method])}</span><button className="tool-button" type="button" title={t('Configure mycological summary')} aria-label={t('Configure mycological summary')} onClick={() => setSummarySettingsOpen(true)}><Settings2 size={16} /></button></div><p><SummaryText text={formatMycologicalSummary(setLengthStats, setWidthStats, setQStats, setUnit, summarySettings, t('SD n/a'))} /></p></div>}
              <div className="set-actions">
                <button className="text-button" type="button" onClick={() => { const record = activeSet(); void exportProject(record.images, record) }}><Download size={14} />{t('Export set')}</button>
                <button className="text-button" type="button" title={t('Combined measurement values with source image names; not an image record file')} onClick={() => exportCsv(measurementSetCsv(measurementSet, setUnit), 'mycrometer-set.csv')}>{t('Export set CSV')}</button>
                <button className="text-button" type="button" title={t('Open project cannot be deleted. Open another project first.')} disabled={setSnapshots.length > 0} onClick={() => { void removeProject(setId, 'set') }}>{t('Clear set')}</button>
              </div>
              <div className="summary-line set-total"><span>{t('Set measurements')}</span><strong>{setMeasurementCount}</strong></div>
            </>}
          </section>}
          </div>

          {(imageBlob || setSnapshots.length > 0) && <div className="panel-bottom" data-mobile-group="results">
            {(calibration || setSnapshots.length > 0) && <div className="summary-line"><span>{t(setSnapshots.length ? 'Set measurements' : 'Total measurements')}</span><strong>{setSnapshots.length ? setMeasurementCount : measurements.length}</strong></div>}
            {((calibration && imageBlob) || setSnapshots.length > 0) && <div className="project-export-actions">
              <button className="button button-export" type="button" onClick={exportActiveProject} disabled={!setSnapshots.length && (!imageBlob || summaryOutlinePending)} title={t(setSnapshots.length ? 'ZIP with all set images, calibrations, geometry and CSV' : 'ZIP with PNG image, calibration, geometry and CSV')}><Download size={16} /> {t(setSnapshots.length ? 'Export set' : 'Export image record')}</button>
              {setSnapshots.length > 0 && calibration && imageBlob && <button className="text-button" type="button" onClick={exportActiveImageRecord} disabled={summaryOutlinePending} title={t('ZIP with PNG image, calibration, geometry and CSV')}><Download size={14} />{t('Export current image record')}</button>}
            </div>}
            <div className="storage-status" role="status"><Save size={13} />{t(imageBlob && !calibration ? 'Not saved - calibration required' : storageStatus)}</div>
            {(calibration || setSnapshots.length > 0) && <p className="storage-warning">{t('Browser storage can be cleared. Export a ZIP backup to keep a separate copy.')}</p>}
            <p className="privacy-note"><span aria-hidden="true">◈</span> {t('Images stay on this device')}</p>
          </div>}
          </div>
          </>}
        </aside>
      </section>
      <nav className="mobile-workflow" aria-label={t(selectingReference || matchingBusy ? 'Auto-detect' : 'Workflow')}>
        {(selectingReference || matchingBusy) ? <>
          <span className="mobile-detection-running" role="status">{t(selectingReference ? 'Auto-detect' : 'Detecting…')}</span>
          <button type="button" onClick={cancelAutoDetect}>{t('Cancel')}</button>
        </> : processingOpen ? (
          <button type="button" data-panel="crop" aria-controls="measure-panel" aria-expanded={mobilePanel === 'crop'} onClick={() => setMobilePanel((panel) => panel === 'crop' ? null : 'crop')}>{t(calibration || measurements.length ? 'Crop image' : 'Crop and resample')}</button>
        ) : <>
          {imageSize && !calibration && <button type="button" data-panel="scale" aria-controls="measure-panel" aria-expanded={mobilePanel === 'scale'} onClick={() => setMobilePanel((panel) => panel === 'scale' ? null : 'scale')}>{t('Image scale')}</button>}
          {calibration && <button type="button" data-action="auto-detect" disabled={!imageSize || detecting || selectingReference || matchingBusy || mobileDetectionStage === 'exhausted'} title={t(mobileDetectionStage === 'exhausted' ? 'No new spores found with either detector · change measurements or rejections to search again' : mobileDetectionStage === 'multi' ? 'The next search uses slower multi-pipeline matching' : 'Auto-detect')} onClick={startAutoDetect}>{t(mobileDetectionStage === 'multi' ? 'Auto-detect (slower)' : 'Auto-detect')}</button>}
          {(calibration || measurements.length > 0) && <button type="button" data-panel="measurements" aria-controls="measure-panel" aria-expanded={mobilePanel === 'measurements'} onClick={() => setMobilePanel((panel) => panel === 'measurements' ? null : 'measurements')}>{t('Measurements')} ({measurements.length})</button>}
          {(imageBlob || setSnapshots.length > 0) && <button type="button" data-panel="results" aria-controls="measure-panel" aria-expanded={mobilePanel === 'results'} onClick={() => setMobilePanel((panel) => panel === 'results' ? null : 'results')}>{t('Results')}</button>}
        </>}
      </nav>
      {libraryOpen && <ProjectLibrary imageRecords={savedImageRecords} sets={savedSets} activeImageRecordId={imageId} activeSetId={setSnapshots.length ? setId : ''} onOpen={openStoredImageRecord} onOpenSet={openStoredSet} onDelete={(id, kind) => { if (window.confirm(t('Delete this saved project?'))) void removeProject(id, kind) }} onDeleteMany={removeProjects} onExport={(record) => { void exportProject([record]) }} onExportSet={(record) => { void exportProject(record.images, record) }} onClose={() => setLibraryOpen(false)} t={t} />}
      {summarySettingsOpen && <SummarySettingsDialog settings={summarySettings} onChange={setSummarySettings} onClose={() => setSummarySettingsOpen(false)} t={t} />}
      <div className="detection-notice" role="status" aria-live="polite" aria-atomic="true">
        {detectionNotice && detectionNotice.imageUrl === imageUrl && <>
          <strong>{t('No object found')}</strong>
          <span>{t('Drag on the image to draw a manual box.')}</span>
        </>}
      </div>
      {previewOpen && imageRef.current && imageSize && (
        <DetectionPreviewDialog
          key={imageUrl}
          image={imageRef.current}
          initialPoint={lastDetectionPointRef.current}
          expertMode={expertMode}
          sensitivity={detectionSensitivity}
          closingStrength={closingStrength}
          minimumArea={minimumObjectArea}
          maximumArea={maximumObjectArea}
          noiseFilter={noiseFilter}
          onNoiseFilterChange={setNoiseFilter}
          recoverNearby={recoverNearby}
          onRecoverNearbyChange={setRecoverNearby}
          onSensitivityChange={setDetectionSensitivity}
          onClosingStrengthChange={setClosingStrength}
          onPointChange={(point) => { lastDetectionPointRef.current = point }}
          translate={t}
          onClose={() => {
            setPreviewOpen(false)
            requestAnimationFrame(() => previewButtonRef.current?.focus())
          }}
        />
      )}
      {detectionReview && imageRef.current && imageSize && (
        <DetectionReviewDialog
          image={imageRef.current}
          imageSize={imageSize}
          detections={scoredReview ?? detectionReview}
          hasMoreCandidates={hasMoreReviewCandidates}
          busy={recordingDetections || rejectingDetection}
          editing={editingReviewId !== null}
          error={detectionReviewError ? translateStatus(detectionReviewError, locale) : undefined}
          translate={t}
          formatDimensions={(box) => {
            const pixelsPerUnit = calibration?.pixelsPerUnit ?? 1
            return `${formatLength(box.width / pixelsPerUnit)} × ${formatLength(box.height / pixelsPerUnit)} ${calibration?.unit ?? 'px'}`
          }}
          onRemove={rejectReviewedDetection}
          onEdit={(detection) => {
            setEditingReviewId(detection.id)
            setSelectingReference(false)
            setBoxEditor({ objectId: `review-${detection.id}`, measurementId: null, rect: detection })
          }}
          onCancel={() => {
            setDetectionReview(null)
            setDetectionReviewError(null)
            setEditingReviewId(null)
            if (showMobileDetectionResults) closeMobileDetectionResults()
            else if (!detectionReview.length) requestAnimationFrame(() => {
              const target = isMobile
                ? document.querySelector<HTMLButtonElement>('.mobile-workflow [data-action="auto-detect"]:not(:disabled)')
                  ?? document.querySelector<HTMLButtonElement>('.mobile-menu-toggle')
                : document.querySelector<HTMLButtonElement>('.auto-detect-button:not(:disabled)')
              target?.focus()
            })
          }}
          onAccept={() => void acceptReviewedDetections()}
        />
      )}
      {boxEditor && imageRef.current && imageSize && (
        <BoxEditorDialog
          image={imageRef.current}
          imageSize={imageSize}
          editor={boxEditor}
          reference={selectingReference}
          unit={calibration?.unit ?? 'px'}
          pixelsPerUnit={calibration?.pixelsPerUnit ?? 1}
          onChange={setBoxEditor}
          translate={t}
          onAccept={acceptBoxEdit}
          onDelete={!selectingReference && boxEditor.measurementId !== null && calibration ? () => {
            setMeasurements((current) => current.filter((measurement) => measurement.id !== boxEditor.measurementId))
            setBoxEditor(null)
            setStatus('Measurement deleted')
          } : undefined}
          onClose={() => {
            setBoxEditor(null)
            if (editingReviewId) {
              setEditingReviewId(null)
              return
            }
            setStatus(selectingReference ? 'Click a representative spore to use as the reference' : boxEditor.measurementId === null ? 'Box discarded' : 'Box changes discarded')
          }}
        />
      )}
    </main>
  )
}

type DetectionPreviewDialogProps = {
  image: HTMLImageElement
  initialPoint: Point | null
  expertMode: boolean
  sensitivity: number
  closingStrength: number
  minimumArea: number
  maximumArea: number
  noiseFilter: NoiseFilter
  onNoiseFilterChange: (value: NoiseFilter) => void
  recoverNearby: boolean
  onRecoverNearbyChange: (value: boolean) => void
  onSensitivityChange: (value: number) => void
  onClosingStrengthChange: (value: number) => void
  onPointChange: (point: Point) => void
  translate: (text: string) => string
  onClose: () => void
}

function DetectionPreviewDialog({ image, initialPoint, expertMode, sensitivity, closingStrength, minimumArea, maximumArea, noiseFilter, onNoiseFilterChange, recoverNearby, onRecoverNearbyChange, onSensitivityChange, onClosingStrengthChange, onPointChange, translate: t, onClose }: DetectionPreviewDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const overviewRef = useRef<HTMLImageElement>(null)
  const overviewViewportRef = useRef<HTMLDivElement>(null)
  const overviewZoomRef = useRef(1)
  const overviewPointersRef = useRef(new Map<number, Point>())
  const overviewDragRef = useRef<{ start: Point; scroll: Point; moved: boolean } | null>(null)
  const overviewPinchRef = useRef<{ distance: number; zoom: number; source: Point } | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [overviewZoom, setOverviewZoom] = useState(1)
  const [overviewSize, setOverviewSize] = useState({ width: 1, height: 1 })
  const [point, setPoint] = useState<Point>(initialPoint ?? { x: image.naturalWidth / 2, y: image.naturalHeight / 2 })
  const [mode, setMode] = useState<keyof DetectionPreview>('dark')
  const [preview, setPreview] = useState<DetectionPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const modes = ['original', 'dark', 'bright'] as const
  const modeLabels = { original: 'Original', dark: 'Dark objects', bright: 'Light objects' }
  const radius = Math.min(128, Math.max(image.naturalWidth, image.naturalHeight))
  const cropLeft = Math.max(0, Math.floor(point.x - radius))
  const cropTop = Math.max(0, Math.floor(point.y - radius))
  const cropRight = Math.min(image.naturalWidth, Math.ceil(point.x + radius))
  const cropBottom = Math.min(image.naturalHeight, Math.ceil(point.y + radius))
  const overviewScale = Math.min(overviewSize.width / image.naturalWidth, overviewSize.height / image.naturalHeight) * overviewZoom
  const overviewWidth = image.naturalWidth * overviewScale
  const overviewHeight = image.naturalHeight * overviewScale

  const zoomOverview = (value: number, anchor?: Point, source?: Point) => {
    const viewport = overviewViewportRef.current
    const bounds = overviewRef.current?.getBoundingClientRect()
    if (!viewport || !bounds?.width || !bounds.height) return
    const frame = viewport.getBoundingClientRect()
    const focalPoint = anchor ?? { x: frame.left + viewport.clientLeft + viewport.clientWidth / 2, y: frame.top + viewport.clientTop + viewport.clientHeight / 2 }
    const sourcePoint = source ?? { x: clamp((focalPoint.x - bounds.left) / bounds.width, 0, 1), y: clamp((focalPoint.y - bounds.top) / bounds.height, 0, 1) }
    const nextZoom = clamp(value, 1, 16)
    overviewZoomRef.current = nextZoom
    setOverviewZoom(nextZoom)
    requestAnimationFrame(() => {
      if (!viewport.isConnected) return
      const scale = Math.min(viewport.clientWidth / image.naturalWidth, viewport.clientHeight / image.naturalHeight) * nextZoom
      const width = image.naturalWidth * scale
      const height = image.naturalHeight * scale
      viewport.scrollLeft = Math.max(0, (viewport.clientWidth - width) / 2) + sourcePoint.x * width - (focalPoint.x - frame.left - viewport.clientLeft)
      viewport.scrollTop = Math.max(0, (viewport.clientHeight - height) / 2) + sourcePoint.y * height - (focalPoint.y - frame.top - viewport.clientTop)
    })
  }

  useEffect(() => {
    const viewport = overviewViewportRef.current
    if (!viewport) return
    const observer = new ResizeObserver(() => setOverviewSize({ width: viewport.clientWidth, height: viewport.clientHeight }))
    observer.observe(viewport)
    const handleWheel = (event: globalThis.WheelEvent) => {
      if (!event.deltaY) return
      event.preventDefault()
      zoomOverview(overviewZoomRef.current * (event.deltaY < 0 ? 1.2 : 1 / 1.2), { x: event.clientX, y: event.clientY })
    }
    viewport.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      observer.disconnect()
      viewport.removeEventListener('wheel', handleWheel)
    }
  }, [image])

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      dialog?.close()
      document.body.style.overflow = previousOverflow
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    const timeout = window.setTimeout(() => {
      void createDetectionPreview(image, point, sensitivity, noiseFilter, closingStrength, minimumArea, maximumArea).then((result) => {
        if (!cancelled) {
          setPreview(result)
          setLoading(false)
        }
      }).catch(() => {
        if (!cancelled) {
          setFailed(true)
          setLoading(false)
        }
      })
    }, 120)
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [image, point, sensitivity, closingStrength, minimumArea, maximumArea, noiseFilter, retry])

  useEffect(() => {
    const canvas = canvasRef.current
    const source = preview?.[mode]
    if (!canvas || !source) return
    canvas.width = source.width
    canvas.height = source.height
    canvas.getContext('2d')?.drawImage(source, 0, 0)
  }, [preview, mode])

  const selectPoint = (next: Point) => {
    const bounded = { x: clamp(next.x, 0, image.naturalWidth), y: clamp(next.y, 0, image.naturalHeight) }
    setPoint(bounded)
    onPointChange(bounded)
  }

  const startOverviewPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const viewport = event.currentTarget
    overviewPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    viewport.setPointerCapture(event.pointerId)
    if (overviewPointersRef.current.size === 1) {
      overviewDragRef.current = { start: { x: event.clientX, y: event.clientY }, scroll: { x: viewport.scrollLeft, y: viewport.scrollTop }, moved: false }
    } else if (overviewPointersRef.current.size === 2) {
      const [first, second] = [...overviewPointersRef.current.values()]
      const bounds = overviewRef.current!.getBoundingClientRect()
      overviewPinchRef.current = {
        distance: Math.max(1, distance(first, second)),
        zoom: overviewZoomRef.current,
        source: { x: ((first.x + second.x) / 2 - bounds.left) / bounds.width, y: ((first.y + second.y) / 2 - bounds.top) / bounds.height },
      }
      if (overviewDragRef.current) overviewDragRef.current.moved = true
    }
  }

  const moveOverviewPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (!overviewPointersRef.current.has(event.pointerId)) return
    overviewPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const pinch = overviewPinchRef.current
    if (pinch && overviewPointersRef.current.size >= 2) {
      const [first, second] = [...overviewPointersRef.current.values()]
      zoomOverview(pinch.zoom * distance(first, second) / pinch.distance, { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }, pinch.source)
      return
    }
    const drag = overviewDragRef.current
    if (!drag) return
    const deltaX = event.clientX - drag.start.x
    const deltaY = event.clientY - drag.start.y
    if (Math.hypot(deltaX, deltaY) > 5) drag.moved = true
    if (drag.moved) {
      event.currentTarget.scrollLeft = drag.scroll.x - deltaX
      event.currentTarget.scrollTop = drag.scroll.y - deltaY
    }
  }

  const finishOverviewPointer = (event: PointerEvent<HTMLDivElement>, cancelled = false) => {
    if (!overviewPointersRef.current.has(event.pointerId)) return
    const drag = overviewDragRef.current
    overviewPointersRef.current.delete(event.pointerId)
    if (!cancelled && drag && !drag.moved && overviewPointersRef.current.size === 0) {
      const bounds = overviewRef.current!.getBoundingClientRect()
      if (event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom) {
        selectPoint({ x: (event.clientX - bounds.left) / bounds.width * image.naturalWidth, y: (event.clientY - bounds.top) / bounds.height * image.naturalHeight })
      }
    }
    if (overviewPointersRef.current.size < 2) overviewPinchRef.current = null
    const remaining = [...overviewPointersRef.current.values()][0]
    overviewDragRef.current = remaining ? { start: remaining, scroll: { x: event.currentTarget.scrollLeft, y: event.currentTarget.scrollTop }, moved: true } : null
  }

  return (
    <dialog ref={dialogRef} className="detection-preview-dialog" aria-labelledby="detection-preview-title" onCancel={(event) => { event.preventDefault(); onClose() }} onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }} onClick={(event) => {
      if (event.target !== event.currentTarget) return
      const bounds = event.currentTarget.getBoundingClientRect()
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose()
    }}>
      <header className="box-editor-header">
        <h2 id="detection-preview-title">{t('Detection preview')}</h2>
        <button className="box-editor-close" type="button" aria-label={t('Close preview')} title={t('Close preview')} onClick={onClose} autoFocus>×</button>
      </header>
      <div className="detection-preview-body">
        <div className="section-title detection-preview-overview-heading">
          <span>{t('Sample area')}</span>
          <div className="detection-preview-zoom" role="group" aria-label={t('Zoom')}>
            <button className="tool-button" type="button" title={t('Zoom out')} aria-label={t('Zoom out')} disabled={overviewZoom <= 1} onClick={() => zoomOverview(overviewZoomRef.current / 1.5)}>−</button>
            <span>{Math.round(overviewZoom * 100)}%</span>
            <button className="tool-button" type="button" title={t('Zoom in')} aria-label={t('Zoom in')} disabled={overviewZoom >= 16} onClick={() => zoomOverview(overviewZoomRef.current * 1.5)}>+</button>
            <button className="tool-button fit-button" type="button" title={t('Fit image')} aria-label={t('Fit image')} onClick={() => zoomOverview(1)}>{t('Fit')}</button>
          </div>
        </div>
        <div ref={overviewViewportRef} className="detection-preview-overview-viewport" onPointerDown={startOverviewPointer} onPointerMove={moveOverviewPointer} onPointerUp={(event) => finishOverviewPointer(event)} onPointerCancel={(event) => finishOverviewPointer(event, true)}>
          <div className="detection-preview-overview-content" style={{ width: Math.max(overviewSize.width, overviewWidth), height: Math.max(overviewSize.height, overviewHeight) }}>
            <button className="detection-preview-overview" type="button" aria-label={t('Sample area')} style={{ width: overviewWidth, height: overviewHeight, left: Math.max(0, (overviewSize.width - overviewWidth) / 2), top: Math.max(0, (overviewSize.height - overviewHeight) / 2) }} onKeyDown={(event) => {
              const directions: Record<string, Point> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } }
              const direction = directions[event.key]
              if (!direction) return
              event.preventDefault()
              selectPoint({ x: point.x + direction.x * Math.max(1, image.naturalWidth / (50 * overviewZoom)), y: point.y + direction.y * Math.max(1, image.naturalHeight / (50 * overviewZoom)) })
            }}>
              <img ref={overviewRef} src={image.src} alt="" draggable={false} />
              <span className="detection-preview-region" style={{ left: `${cropLeft / image.naturalWidth * 100}%`, top: `${cropTop / image.naturalHeight * 100}%`, width: `${(cropRight - cropLeft) / image.naturalWidth * 100}%`, height: `${(cropBottom - cropTop) / image.naturalHeight * 100}%` }} />
            </button>
          </div>
        </div>
        <label className="detection-preview-filter">
          <span>{t('Noise reduction')}</span>
          <select value={noiseFilter} onChange={(event) => onNoiseFilterChange(event.target.value as NoiseFilter)}>
            <option value="gaussian">{t('Current smoothing')}</option>
            <option value="median">{t('Median')}</option>
            <option value="bilateral">{t('Edge-preserving')}</option>
          </select>
        </label>
        <label className="detection-preview-recovery">
          <input type="checkbox" checked={recoverNearby} onChange={(event) => onRecoverNearbyChange(event.target.checked)} />
          <span>{t('Recover nearby objects')}</span>
        </label>
        <div className="detection-preview-modes" role="group" aria-label={t('Preview mode')}>
          {modes.map((value) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)}>{t(modeLabels[value])}</button>)}
        </div>
        <div className="detection-preview-guide-key">
          <span><i className="detection-preview-guide-dark" />{t('Dark object contours')}</span>
          <span><i className="detection-preview-guide-bright" />{t('Light object contours')}</span>
          <small>{t('Outlines meet the size limits.')}</small>
        </div>
        <div className="detection-preview-image" aria-busy={loading}>
          <canvas ref={canvasRef} aria-label={t(modeLabels[mode])} style={{ visibility: loading || failed ? 'hidden' : 'visible' }} />
          <div className="detection-preview-status" role="status">
            {loading ? t('Updating preview...') : failed ? <><span>{t('Preview unavailable')}</span><button className="button button-small" type="button" onClick={() => setRetry((value) => value + 1)}>{t('Retry')}</button></> : null}
          </div>
        </div>
      </div>
      <footer className="detection-preview-controls">
        <label className="detection-field">
          <span>{t('Gap closing')} <strong>{closingStrength * 2 + 1}×{closingStrength * 2 + 1}</strong></span>
          <input type="range" min="1" max="3" step="1" value={closingStrength} onChange={(event) => onClosingStrengthChange(Number(event.target.value))} />
        </label>
        <div className="sensitivity-endpoints"><span>{t('Smaller gaps')}</span><span>{t('Larger gaps')}</span></div>
        <p className="detection-preview-gap-note">{t('Stronger closing can join nearby objects.')}</p>
        {expertMode && <>
          <label className="detection-field">
            <span>{t('Detection sensitivity')} <strong>{sensitivity}/12</strong></span>
            <input type="range" min="1" max="12" value={sensitivity} onChange={(event) => onSensitivityChange(Number(event.target.value))} />
          </label>
          <div className="sensitivity-endpoints"><span>{t('Strong contrast only')}</span><span>{t('Include weak contrast')}</span></div>
        </>}
      </footer>
    </dialog>
  )
}

type BoxEditorDialogProps = {
  image: HTMLImageElement
  imageSize: Point
  editor: BoxEditorState
  reference?: boolean
  unit: Unit | 'px'
  pixelsPerUnit: number
  onChange: (editor: BoxEditorState) => void
  translate: (text: string) => string
  onAccept: () => void
  onDelete?: () => void
  onClose: () => void
}

function boxEditorHandleMetrics(canvasWidth: number, displayWidth: number, touchLayout: boolean) {
  if (!touchLayout || displayWidth <= 0) return { resizeSize: 14, rotateRadius: 8, hitRadius: 26, rotationOffset: 28, viewportInset: 32, strokeWidth: 1.5 }
  const scale = canvasWidth / displayWidth
  return { resizeSize: 16 * scale, rotateRadius: 10 * scale, hitRadius: 22 * scale, rotationOffset: 32 * scale, viewportInset: 44 * scale, strokeWidth: 1.5 * scale }
}

function sourceToEditorView(point: Point, transform: EditorTransform) {
  const dx = point.x - transform.anchorX
  const dy = point.y - transform.anchorY
  const cosine = Math.cos(transform.rotation)
  const sine = Math.sin(transform.rotation)
  return {
    x: transform.offsetX + (cosine * dx - sine * dy - transform.cropX) * transform.scale,
    y: transform.offsetY + (sine * dx + cosine * dy - transform.cropY) * transform.scale,
  }
}

function editorViewToSource(point: Point, transform: EditorTransform, view: EditorViewState = transform) {
  const viewX = (point.x - view.offsetX) / view.scale + transform.cropX
  const viewY = (point.y - view.offsetY) / view.scale + transform.cropY
  const cosine = Math.cos(transform.rotation)
  const sine = Math.sin(transform.rotation)
  return {
    x: transform.anchorX + cosine * viewX + sine * viewY,
    y: transform.anchorY - sine * viewX + cosine * viewY,
  }
}

function editorViewRotation(box: OrientedBox) {
  return -longAxisFirst(box).angle * Math.PI / 180
}

function BoxEditorDialog({ image, imageSize, editor, reference = false, unit, pixelsPerUnit, onChange, translate: t, onAccept, onDelete, onClose }: BoxEditorDialogProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  const initialRectRef = useRef(normalizeOrientedBox(editor.rect))
  const transformRef = useRef<EditorTransform | null>(null)
  const dragRef = useRef<EditorDrag | null>(null)
  const touchPointersRef = useRef(new Map<number, Point>())
  const pinchRef = useRef<{ distance: number; mid: Point; scale: number; offsetX: number; offsetY: number } | null>(null)
  const panRef = useRef<{ pointerId: number; point: Point } | null>(null)
  const initialScaleRef = useRef(1)
  const [viewVersion, setViewVersion] = useState(0)
  const canvasWidth = 960
  const canvasHeight = 560

  onCloseRef.current = onClose

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const observer = new ResizeObserver(() => setViewVersion((version) => version + 1))
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    closeButtonRef.current?.focus()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return
    canvas.width = canvasWidth
    canvas.height = canvasHeight
    const handles = boxEditorHandleMetrics(canvasWidth, canvas.getBoundingClientRect().width, window.matchMedia('(max-width: 860px), (pointer: coarse)').matches)
    context.fillStyle = '#17221e'
    context.fillRect(0, 0, canvasWidth, canvasHeight)
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'

    let transform = transformRef.current
    if (!transform) {
      const orientedBox = longAxisFirst(initialRectRef.current)
      const paddingX = Math.max(36, orientedBox.width * 0.65)
      const paddingY = Math.max(36, orientedBox.height * 0.65)
      const maximumExtent = Math.hypot(imageSize.x, imageSize.y)
      const cropWidth = Math.min(maximumExtent, Math.max(1, orientedBox.width + paddingX * 2))
      const cropHeight = Math.min(maximumExtent, Math.max(1, orientedBox.height + paddingY * 2))
      const inset = Math.min(handles.viewportInset, (canvasHeight - 1) / 2)
      const scale = Math.min((canvasWidth - inset * 2) / cropWidth, (canvasHeight - inset * 2) / cropHeight)
      const offsetX = (canvasWidth - cropWidth * scale) / 2
      const offsetY = (canvasHeight - cropHeight * scale) / 2
      transform = {
        anchorX: initialRectRef.current.centerX,
        anchorY: initialRectRef.current.centerY,
        rotation: editorViewRotation(initialRectRef.current),
        cropX: -cropWidth / 2,
        cropY: -cropHeight / 2,
        scale,
        offsetX,
        offsetY,
      }
      transformRef.current = transform
      initialScaleRef.current = scale
    }
    const visibleCorners = [
      editorViewToSource({ x: 0, y: 0 }, transform),
      editorViewToSource({ x: canvasWidth, y: 0 }, transform),
      editorViewToSource({ x: canvasWidth, y: canvasHeight }, transform),
      editorViewToSource({ x: 0, y: canvasHeight }, transform),
    ]
    const visibleLeft = clamp(Math.min(...visibleCorners.map((point) => point.x)), 0, imageSize.x)
    const visibleRight = clamp(Math.max(...visibleCorners.map((point) => point.x)), 0, imageSize.x)
    const visibleTop = clamp(Math.min(...visibleCorners.map((point) => point.y)), 0, imageSize.y)
    const visibleBottom = clamp(Math.max(...visibleCorners.map((point) => point.y)), 0, imageSize.y)
    if (visibleRight > visibleLeft && visibleBottom > visibleTop) {
      const cosine = Math.cos(transform.rotation)
      const sine = Math.sin(transform.rotation)
      context.save()
      context.setTransform(
        transform.scale * cosine,
        transform.scale * sine,
        -transform.scale * sine,
        transform.scale * cosine,
        transform.offsetX - transform.scale * (cosine * transform.anchorX - sine * transform.anchorY + transform.cropX),
        transform.offsetY - transform.scale * (sine * transform.anchorX + cosine * transform.anchorY + transform.cropY),
      )
      context.drawImage(
        image,
        visibleLeft, visibleTop, visibleRight - visibleLeft, visibleBottom - visibleTop,
        visibleLeft, visibleTop, visibleRight - visibleLeft, visibleBottom - visibleTop,
      )
      context.restore()
    }

    const corners = boxCorners(editor.rect).map((point) => sourceToEditorView(point, transform))
    const north = sourceToEditorView(boxHandles(editor.rect, 0).find((handle) => handle.handle === 'n')!, transform)
    const rotationHandle = sourceToEditorView(boxHandles(editor.rect, handles.rotationOffset / transform.scale).find((handle) => handle.handle === 'rotate')!, transform)
    context.strokeStyle = '#ef6248'
    context.lineWidth = 2
    context.beginPath()
    context.moveTo(corners[0].x, corners[0].y)
    corners.slice(1).forEach((point) => context.lineTo(point.x, point.y))
    context.closePath()
    context.stroke()
    context.beginPath()
    context.moveTo(north.x, north.y)
    context.lineTo(rotationHandle.x, rotationHandle.y)
    context.stroke()
    boxHandles(editor.rect, handles.rotationOffset / transform.scale).forEach(({ handle, ...sourceHandle }) => {
      const { x, y } = sourceToEditorView(sourceHandle, transform)
      if (handle === 'rotate') {
        context.beginPath()
        context.fillStyle = '#d7f06a'
        context.strokeStyle = '#536a35'
        context.lineWidth = handles.strokeWidth
        context.arc(x, y, handles.rotateRadius, 0, Math.PI * 2)
        context.fill()
        context.stroke()
        return
      }
      context.fillStyle = '#fffdf1'
      context.fillRect(x - handles.resizeSize / 2, y - handles.resizeSize / 2, handles.resizeSize, handles.resizeSize)
      context.strokeStyle = '#b43c2b'
      context.lineWidth = handles.strokeWidth
      context.strokeRect(x - handles.resizeSize / 2, y - handles.resizeSize / 2, handles.resizeSize, handles.resizeSize)
    })
  }, [canvasHeight, canvasWidth, editor, image, imageSize, viewVersion])

  const canvasPoint = (event: PointerEvent<HTMLCanvasElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    return {
      x: (event.clientX - bounds.left) * canvasWidth / bounds.width,
      y: (event.clientY - bounds.top) * canvasHeight / bounds.height,
    }
  }

  // Keeps the source point under `from` at `to` after changing scale.
  const setView = (base: { scale: number; offsetX: number; offsetY: number }, nextScale: number, from: Point, to: Point) => {
    const transform = transformRef.current
    if (!transform) return
    const sourcePoint = editorViewToSource(from, transform, base)
    const viewX = Math.cos(transform.rotation) * (sourcePoint.x - transform.anchorX)
      - Math.sin(transform.rotation) * (sourcePoint.y - transform.anchorY)
    const viewY = Math.sin(transform.rotation) * (sourcePoint.x - transform.anchorX)
      + Math.cos(transform.rotation) * (sourcePoint.y - transform.anchorY)
    transform.scale = nextScale
    transform.offsetX = to.x - (viewX - transform.cropX) * nextScale
    transform.offsetY = to.y - (viewY - transform.cropY) * nextScale
    setViewVersion((version) => version + 1)
  }

  const scaleLimits = () => {
    const initial = initialScaleRef.current
    return { min: initial * 0.5, max: initial * 40 }
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const handleWheel = (event: globalThis.WheelEvent) => {
      const transform = transformRef.current
      if (!transform) return
      event.preventDefault()
      const bounds = canvas.getBoundingClientRect()
      const point = { x: (event.clientX - bounds.left) * canvasWidth / bounds.width, y: (event.clientY - bounds.top) * canvasHeight / bounds.height }
      const limits = scaleLimits()
      const nextScale = clamp(transform.scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15), limits.min, limits.max)
      setView(transform, nextScale, point, point)
    }
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sourcePoint = (event: PointerEvent<HTMLCanvasElement>) => {
    const transform = transformRef.current
    if (!transform) return null
    const point = canvasPoint(event)
    const source = editorViewToSource(point, transform)
    return {
      x: clamp(source.x, 0, imageSize.x),
      y: clamp(source.y, 0, imageSize.y),
    }
  }

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    const transform = transformRef.current
    if (!transform) return
    const point = canvasPoint(event)
    if (event.pointerType === 'touch') {
      touchPointersRef.current.set(event.pointerId, point)
      if (touchPointersRef.current.size >= 2) {
        const [a, b] = [...touchPointersRef.current.values()]
        pinchRef.current = { distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, scale: transform.scale, offsetX: transform.offsetX, offsetY: transform.offsetY }
        dragRef.current = null
        panRef.current = null
        return
      }
    }
    const metrics = boxEditorHandleMetrics(canvasWidth, event.currentTarget.getBoundingClientRect().width, window.matchMedia('(max-width: 860px), (pointer: coarse)').matches)
    const handles = boxHandles(editor.rect, metrics.rotationOffset / transform.scale)
      .map(({ handle, ...point }) => ({ handle, ...sourceToEditorView(point, transform) }))
    const nearest = handles
      .map((handle) => ({ ...handle, distance: Math.hypot(handle.x - point.x, handle.y - point.y) }))
      .sort((a, b) => a.distance - b.distance)[0]
    if (!nearest || nearest.distance > metrics.hitRadius) {
      panRef.current = { pointerId: event.pointerId, point }
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    const start = sourcePoint(event)
    if (!start) return
    const nearestSource = editorViewToSource(nearest, transform)
    const offset = nearest.handle === 'rotate'
      ? { x: 0, y: 0 }
      : { x: nearestSource.x - start.x, y: nearestSource.y - start.y }
    dragRef.current = { handle: nearest.handle, rect: editor.rect, start, offset }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const transform = transformRef.current
    if (event.pointerType === 'touch' && touchPointersRef.current.has(event.pointerId)) {
      touchPointersRef.current.set(event.pointerId, canvasPoint(event))
      const pinch = pinchRef.current
      if (pinch && touchPointersRef.current.size >= 2) {
        const [a, b] = [...touchPointersRef.current.values()]
        const limits = scaleLimits()
        const nextScale = clamp(pinch.scale * Math.hypot(a.x - b.x, a.y - b.y) / pinch.distance, limits.min, limits.max)
        setView(pinch, nextScale, pinch.mid, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
        return
      }
    }
    const pan = panRef.current
    if (pan && transform && pan.pointerId === event.pointerId) {
      const point = canvasPoint(event)
      transform.offsetX += point.x - pan.point.x
      transform.offsetY += point.y - pan.point.y
      pan.point = point
      setViewVersion((version) => version + 1)
      return
    }
    const drag = dragRef.current
    const point = sourcePoint(event)
    if (!drag || !point) return
    const adjustedPoint = { x: point.x + drag.offset.x, y: point.y + drag.offset.y }
    const nextRect = drag.handle === 'rotate'
      ? rotateOrientedBox(drag.rect, drag.start, point)
      : resizeOrientedBox(drag.rect, drag.handle, adjustedPoint)
    onChange({ ...editor, rect: constrainBoxToImage(nextRect, imageSize) })
  }

  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    touchPointersRef.current.delete(event.pointerId)
    if (touchPointersRef.current.size < 2) pinchRef.current = null
    dragRef.current = null
    panRef.current = null
  }

  return (
    <div className="box-editor-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section className="box-editor-dialog" role="dialog" aria-modal="true" aria-labelledby="box-editor-title">
        <header className="box-editor-header">
          <div>
            <span className="eyebrow">{t(reference ? 'REFERENCE SPORE' : 'OBJECT BOX')} · {editor.objectId}</span>
            <h2 id="box-editor-title">{t('Refine oriented box')}</h2>
          </div>
          <button ref={closeButtonRef} className="box-editor-close" type="button" aria-label={t('Cancel box edit')} onClick={onClose}>×</button>
        </header>
        {editor.nearby && <div className="nearby-object-notice" role="status">{t('Nearby object selected')}</div>}
        <canvas
          ref={canvasRef}
          className="box-editor-canvas"
          aria-label={t('Zoomed image crop with draggable edge, corner, and rotation handles')}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
        <footer className="box-editor-footer">
          <span className="box-editor-dimensions">{formatBoxDimensionsText(editor.rect.width, editor.rect.height, { pixelsPerUnit, unit })}</span>
          <div className="box-editor-actions">
            {onDelete && editor.measurementId !== null && !reference && <button className="button box-editor-delete" type="button" onClick={onDelete}><Trash2 size={16} aria-hidden="true" />{t('Delete')}</button>}
            <button className="button box-editor-cancel" type="button" onClick={onClose}>{t('Cancel')}</button>
            <button className="button button-primary" type="button" onClick={onAccept}>{t(reference ? 'Set as reference' : 'Accept dimensions')}</button>
          </div>
        </footer>
      </section>
    </div>
  )
}

export function formatBoxDimensionsText(width: number, height: number, calibration?: { pixelsPerUnit: number, unit: string }) {
  const length = Math.max(width, height)
  const breadth = Math.min(width, height)
  if (calibration) {
    return `${formatLength(length / calibration.pixelsPerUnit)} × ${formatLength(breadth / calibration.pixelsPerUnit)} ${calibration.unit}`
  }
  return `${length.toFixed(0)} × ${breadth.toFixed(0)} px`
}

function formatLength(length: number) {
  if (length >= 100) return length.toFixed(1)
  return length.toFixed(2)
}

export default App
