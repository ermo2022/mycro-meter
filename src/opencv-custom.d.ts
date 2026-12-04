import type { Mat } from '@techstark/opencv-js'

declare module '@techstark/opencv-js' {
  export function fastNlMeansDenoising(
    src: Mat,
    dst: Mat,
    h?: number,
    templateWindowSize?: number,
    searchWindowSize?: number,
  ): void
}
