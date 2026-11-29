import { measurementSetBoxes, type MeasurementSetImage, type Unit } from './measurementCsv'
import { formatMycologicalSummary, summarize, type SummaryMethod } from './mycologicalSummary'

const methods: { method: SummaryMethod; label: string }[] = [
  { method: 'p10-p90', label: '10-90 percentiles' },
  { method: 'p05-p95', label: '5-95 percentiles' },
  { method: 'sd1', label: 'Mean +/- 1 SD' },
  { method: 'sd2', label: 'Mean +/- 2 SD' },
]

export function measurementSetOverview(name: string, images: MeasurementSetImage[], unit: Unit): string {
  const section = (title: string, entries: MeasurementSetImage[]) => {
    const boxes = measurementSetBoxes(entries, unit)
    const count = entries.reduce((total, image) => total + image.measurements.length, 0)
    const lines = [
      title,
      `Measurements: ${count}; boxes (N): ${boxes.length}; distances: ${count - boxes.length}`,
    ]
    if (!boxes.length) return [...lines, 'No box measurements; mycological statistics are not available.'].join('\n')
    const length = summarize(boxes.map((box) => box.length))
    const width = summarize(boxes.map((box) => box.width))
    const q = summarize(boxes.map((box) => box.q))
    for (const { method, label } of methods) {
      lines.push('', label)
      for (const extremes of [true, false]) {
        lines.push(`${extremes ? 'Full' : 'Simplified'}: ${formatMycologicalSummary(
          length, width, q, unit, { method, extremes, decimals: 2 }, 'SD n/a',
        )}`)
      }
    }
    return lines.join('\n')
  }

  return [
    'Mycrometer - Mycological overview',
    `Set: ${JSON.stringify(name)}`,
    `Images: ${images.length}`,
    `Unit: ${unit} (all dimensions converted using each image's saved calibration)`,
    '',
    'Statistics use accepted box measurements only; distances are excluded.',
    'Set statistics pool individual boxes, not image averages.',
    'Length is the longer box axis; width is the shorter axis; Q = length / width.',
    'N = box count; Me = median length x median width; Qe = median Q.',
    'Percentiles use linear interpolation. SD is sample standard deviation (n - 1); SD n/a for N = 1.',
    'Full: includes N and observed extremes (parentheses for percentiles; square brackets for SD).',
    'Simplified: omits N and observed extremes. Values use up to 2 decimals, without trailing zeros.',
    '',
    section('TOTAL SET', images),
    ...images.map((image, index) => [
      '',
      section(`IMAGE ${index + 1}: ${JSON.stringify(image.imageName)}\nImage ID: ${JSON.stringify(image.id)}`, [image]),
    ].join('\n')),
    '',
  ].join('\n')
}
