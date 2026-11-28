import ExcelJS from 'exceljs'

/**
 * A workbook, read from an .xlsx file's bytes.
 *
 * ExcelJS types `xlsx.load` with a `Buffer` of its own, declared as an ArrayBuffer, which Node's
 * Buffer is not; at runtime it hands the bytes to JSZip, which reads a Node Buffer as it is.
 */
export async function loadWorkbook(bytes: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook()
  // ExcelJS's types ask for an ArrayBuffer; its runtime reads a Node Buffer just the same.
  await workbook.xlsx.load(bytes as unknown as Parameters<ExcelJS.Xlsx['load']>[0])
  return workbook
}
