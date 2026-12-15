// src/utils/logbookPdf.js
// Genera el PDF de bitácoras (formato carta) con encabezado, registros numerados y pie con página.
const path = require('path');
const PDFDocument = require('pdfkit');
const { SECTIONS, describeRecord, evidencePhotos } = require('./logbook');

const LOGO = path.join(__dirname, '..', 'assets', 'agua24-logo.jpg');
const INK = '#16324f', MUTED = '#5b6b7b', LINE = '#d5dde5', ACCENT = '#0f766e', BAND = '#e8f3f1';
const MARGIN = 40, THUMB = 80, THUMB_GAP = 8;

let sharp = null;
try { sharp = require('sharp'); } catch { sharp = null; }

const dateTimeFmt = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dateFmt = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: 'short', year: 'numeric' });
const fmtDateTime = (value) => dateTimeFmt.format(new Date(value));
const fmtDate = (value) => dateFmt.format(new Date(value));

// Miniatura JPEG ligera (~10 KB) para que el PDF de un año quede chico.
async function thumbnail(dataUrl) {
  const match = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const input = Buffer.from(match[2], 'base64');
  if (sharp) {
    try { return await sharp(input).rotate().resize(260, 260, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 55 }).toBuffer(); }
    catch { return null; }
  }
  return /jpe?g|png/i.test(match[1]) ? input : null;
}

/**
 * header: { businessName, address, serialNumber, machineId, responsible, rangeLabel, from, to, generatedAt }
 * sections: [{ key, records: [record with performedBy {name,email}] }]
 * loadPhotos(record) -> Promise<record.photos> (se cargan uno por uno para no llenar la memoria)
 */
async function renderLogbookPdf({ header, sections, loadPhotos }) {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: MARGIN, bottom: MARGIN + 18, left: MARGIN, right: MARGIN }, bufferPages: true,
    info: { Title: `Bitácora ${header.businessName || header.machineId}`, Author: 'Agua/24', Creator: 'EVA · Agua/24' } });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - 24;

  const smallHeader = () => {
    try { doc.image(LOGO, MARGIN, MARGIN - 8, { height: 24 }); } catch { /* sin logo */ }
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(`${header.businessName || header.machineId} · Serie ${header.serialNumber || '—'} · ${fmtDate(header.from)} – ${fmtDate(header.to)}`, MARGIN + 90, MARGIN, { width: width - 90, align: 'right' });
    doc.moveTo(MARGIN, MARGIN + 22).lineTo(MARGIN + width, MARGIN + 22).strokeColor(LINE).lineWidth(0.7).stroke();
    doc.y = MARGIN + 32;
  };
  const ensure = (height) => { if (doc.y + height > bottom()) { doc.addPage(); smallHeader(); } };

  // Encabezado principal.
  try { doc.image(LOGO, MARGIN, MARGIN - 6, { height: 44 }); } catch { /* sin logo */ }
  doc.font('Helvetica-Bold').fontSize(15).fillColor(INK).text('Bitácoras de la máquina purificadora', MARGIN + 150, MARGIN, { width: width - 150, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('Mantenimiento · Limpieza y sanitización · Análisis de agua', MARGIN + 150, doc.y + 2, { width: width - 150, align: 'right' });
  let y = MARGIN + 58;
  const rows = [
    ['Comercio', header.businessName || '—'], ['Domicilio', header.address || '—'],
    ['Número de serie', header.serialNumber || '—'], ['Máquina', header.machineId],
    ['Responsable', header.responsible || '—'], ['Periodo', `${header.rangeLabel}: ${fmtDate(header.from)} al ${fmtDate(header.to)}`],
    ['Fecha de descarga', fmtDateTime(header.generatedAt)],
  ];
  const boxTop = y;
  doc.font('Helvetica').fontSize(9.5);
  const labelW = 100;
  const rowHeights = rows.map(([, value]) => Math.max(14, doc.heightOfString(value, { width: width - labelW - 20 }) + 4));
  const boxH = rowHeights.reduce((a, b) => a + b, 0) + 12;
  doc.roundedRect(MARGIN, boxTop, width, boxH, 6).fillAndStroke('#f7fafc', LINE);
  y = boxTop + 7;
  rows.forEach(([label, value], index) => {
    doc.font('Helvetica-Bold').fillColor(MUTED).fontSize(9).text(label, MARGIN + 10, y, { width: labelW });
    doc.font('Helvetica').fillColor(INK).fontSize(9.5).text(value, MARGIN + 10 + labelW, y, { width: width - labelW - 20 });
    y += rowHeights[index];
  });
  doc.y = boxTop + boxH + 16;

  for (const section of sections) {
    const meta = SECTIONS[section.key];
    ensure(60);
    const bandY = doc.y;
    doc.rect(MARGIN, bandY, width, 24).fill(BAND);
    doc.font('Helvetica-Bold').fontSize(11.5).fillColor(ACCENT).text(meta.title, MARGIN + 10, bandY + 7, { width: width - 120 });
    doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`${section.records.length} registro${section.records.length === 1 ? '' : 's'}`, MARGIN, bandY + 8, { width: width - 10, align: 'right' });
    doc.y = bandY + 32;
    if (!section.records.length) {
      doc.font('Helvetica-Oblique').fontSize(9.5).fillColor(MUTED).text('Sin registros en el periodo.', MARGIN + 10, doc.y);
      doc.y += 14;
      continue;
    }
    let number = 0;
    for (const record of section.records) {
      number += 1;
      const info = describeRecord(record);
      const photoSources = info.photoKeys !== null && record.kind === 'LAB' ? [] : evidencePhotos({ ...record, photos: await loadPhotos(record) }, info.photoKeys);
      const thumbs = [];
      for (const item of photoSources) { const buffer = await thumbnail(item.src); if (buffer) thumbs.push({ buffer, label: item.label }); }
      const by = record.performedBy ? (record.performedBy.name || record.performedBy.email) : 'Administración Agua/24';
      doc.font('Helvetica').fontSize(9);
      const textW = width - 34;
      const linesH = info.lines.reduce((sum, line) => sum + doc.heightOfString(line, { width: textW }) + 2, 0);
      const blockH = 18 + linesH + (thumbs.length ? THUMB + 14 : 0) + 10;
      ensure(Math.min(blockH, bottom() - MARGIN - 40));
      const top = doc.y;
      doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(`${number}.`, MARGIN + 6, top, { width: 24 });
      doc.text(info.title, MARGIN + 30, top, { width: width - 230, continued: false });
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(`${fmtDateTime(record.performedAt)} · Realizó: ${by}`, MARGIN + 30, top, { width: width - 34, align: 'right' });
      doc.y = top + 16;
      doc.font('Helvetica').fontSize(9).fillColor(INK);
      for (const line of info.lines) { ensure(14); doc.text(line, MARGIN + 30, doc.y, { width: textW }); doc.y += 2; }
      if (thumbs.length) {
        ensure(THUMB + 14);
        const rowY = doc.y + 2;
        thumbs.forEach((thumb, index) => {
          const x = MARGIN + 30 + index * (THUMB + THUMB_GAP);
          try { doc.image(thumb.buffer, x, rowY, { fit: [THUMB, THUMB], align: 'center', valign: 'center' }); } catch { /* imagen inválida */ }
          doc.rect(x, rowY, THUMB, THUMB).lineWidth(0.5).strokeColor(LINE).stroke();
          if (thumb.label) doc.font('Helvetica').fontSize(6.5).fillColor(MUTED).text(thumb.label, x, rowY + THUMB + 2, { width: THUMB, height: 9, ellipsis: true });
        });
        doc.y = rowY + THUMB + 12;
      }
      doc.moveTo(MARGIN + 30, doc.y + 2).lineTo(MARGIN + width, doc.y + 2).strokeColor(LINE).lineWidth(0.5).stroke();
      doc.y += 10;
    }
    doc.y += 6;
  }

  ensure(40);
  doc.font('Helvetica').fontSize(8).fillColor(MUTED)
    .text('Documento generado desde la app EVA de Agua/24 con los registros capturados en sitio. Las fotos originales y los reportes de laboratorio se conservan en la app.', MARGIN, doc.y + 6, { width });

  const range = doc.bufferedPageRange();
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index);
    doc.page.margins.bottom = 0;
    const footY = doc.page.height - MARGIN - 6;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    doc.text(`${header.businessName || header.machineId} · Serie ${header.serialNumber || '—'}`, MARGIN, footY, { width: width / 2, lineBreak: false });
    doc.text(`Página ${index + 1} de ${range.count}`, MARGIN + width / 2, footY, { width: width / 2, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}

module.exports = { renderLogbookPdf, thumbnail };
