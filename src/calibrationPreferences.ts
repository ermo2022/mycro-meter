import { units, type Calibration } from './measurementCsv'

export type AutoCalibrationPreset = {
  id: string
  name: string
  calibration: Calibration
}

const STORAGE_KEY = 'mycrometer-auto-calibration'

export function readAutoCalibrationPreset(): AutoCalibrationPreset | null {
  const stored = window.localStorage.getItem(STORAGE_KEY)
  if (!stored) return null

  let value: unknown
  try {
    value = JSON.parse(stored)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const preset = value as Record<string, unknown>
  if (typeof preset.id !== 'string' || !preset.id ||
    typeof preset.name !== 'string' || !preset.name.trim() ||
    !preset.calibration || typeof preset.calibration !== 'object') return null

  const calibration = preset.calibration as Record<string, unknown>
  if (typeof calibration.pixelsPerUnit !== 'number' || !Number.isFinite(calibration.pixelsPerUnit) ||
    calibration.pixelsPerUnit <= 0) return null
  const unit = units.find((candidate) => candidate === calibration.unit)
  if (!unit) return null

  return {
    id: preset.id,
    name: preset.name.trim(),
    calibration: {
      pixelsPerUnit: calibration.pixelsPerUnit,
      unit,
    },
  }
}

export function saveAutoCalibrationPreset(preset: AutoCalibrationPreset | null) {
  if (preset) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preset))
  else window.localStorage.removeItem(STORAGE_KEY)
}
