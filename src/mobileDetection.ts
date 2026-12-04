export type MobileDetectionStage = 'default' | 'multi' | 'exhausted'

export type MobileDetectionInputs = {
  imageUrl: string
  imageId: string
  measurements: readonly unknown[]
  rejections: readonly unknown[]
  settings: object
  setSnapshots: readonly unknown[]
}

export type MobileDetectionProgress = MobileDetectionInputs & { stage: MobileDetectionStage }

export function currentMobileDetectionStage(progress: MobileDetectionProgress | null, inputs: MobileDetectionInputs): MobileDetectionStage {
  return progress
    && progress.imageUrl === inputs.imageUrl
    && progress.imageId === inputs.imageId
    && progress.measurements === inputs.measurements
    && progress.rejections === inputs.rejections
    && progress.settings === inputs.settings
    && progress.setSnapshots === inputs.setSnapshots
    ? progress.stage : 'default'
}

export function nextMobileDetectionStage(mode: 'default' | 'multi', hasNewCandidates: boolean): MobileDetectionStage {
  if (hasNewCandidates) return mode
  return mode === 'default' ? 'multi' : 'exhausted'
}
