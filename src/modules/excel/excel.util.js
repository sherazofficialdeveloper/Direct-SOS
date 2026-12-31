const ExcelJS = require('exceljs');
const ApiError = require('../../utils/ApiError');

/**
 * Protects spreadsheet consumers from CSV/Excel formula injection.
 * Any string starting with =, +, -, @, tab, or CR (even after leading spaces)
 * is prefixed with a single quote so Excel treats it as literal text.
 */
function sanitizeExcelCell(value) {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const str = String(value);
  if (/^[\s\u0000-\u001F\u007F-\u009F]*[=+\-@]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

async function buildWorkbookBuffer(sheets) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'dot SOS';
  workbook.created = new Date();

  for (const sheetDef of sheets) {
    const safeName = String(sheetDef.name || 'Sheet1')
      .replace(/[\\/*?:[\]]/g, '_')
      .slice(0, 31) || 'Sheet1';
    const sheet = workbook.addWorksheet(safeName);
    const columns = sheetDef.columns || [];
    sheet.columns = columns.map((col) => ({
      header: col.header,
      key: col.key,
      width: col.width || 22,
    }));

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true };

    for (const row of sheetDef.rows || []) {
      const sanitizedRow = {};
      for (const col of columns) {
        sanitizedRow[col.key] = sanitizeExcelCell(row[col.key]);
      }
      sheet.addRow(sanitizedRow);
    }
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

function normalizeCellText(cellValue) {
  if (cellValue === null || cellValue === undefined) {
    return '';
  }
  if (typeof cellValue === 'object') {
    if (cellValue.text !== undefined) return String(cellValue.text).trim();
    if (Array.isArray(cellValue.richText)) {
      return cellValue.richText.map((part) => part.text || '').join('').trim();
    }
    if (cellValue.result !== undefined) return String(cellValue.result).trim();
  }
  return String(cellValue).trim();
}

async function readXlsxRows(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw ApiError.badRequest('Uploaded Excel file is empty');
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw ApiError.badRequest('Invalid or corrupted .xlsx workbook');
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) {
    throw ApiError.badRequest('Workbook does not contain any worksheets');
  }

  const headerRow = sheet.getRow(1);
  const headers = [];
  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    headers[colNumber] = normalizeCellText(cell.value);
  });

  const nonEmptyHeaders = headers.filter(Boolean);
  if (nonEmptyHeaders.length === 0) {
    throw ApiError.badRequest('Workbook header row is empty');
  }

  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const record = {};
    let hasValue = false;
    headers.forEach((header, colNumber) => {
      if (!header) return;
      const val = normalizeCellText(row.getCell(colNumber).value);
      if (val !== '') hasValue = true;
      record[header] = val;
    });
    if (hasValue) {
      rows.push({ rowNumber, data: record });
    }
  });

  return { headers: nonEmptyHeaders, rows };
}

module.exports = {
  sanitizeExcelCell,
  buildWorkbookBuffer,
  readXlsxRows,
};

