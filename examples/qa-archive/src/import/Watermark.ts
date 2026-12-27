/** Watermark rows: filled in by the next step. */
import type { Row } from "./Rows.ts"

export const isWatermark = (_table: string, _row: Row): boolean => false
