import {
  SCHOOL_INFO,
  TIME_SLOTS,
  type GridDaySchedule,
  type PeriodDetail,
  type RoomDaySchedule,
} from '../data/roomGroups';
import { formatWebUntisDayHeader, normalizeSearchText } from './dateUtils';
import { getFontOption, type PrintStyleOptions } from './printOptions';
import type { PrintJobConfig } from '../components/PrintCenterModal';

function detailMatchesTeacher(
  detail: PeriodDetail,
  normalizedTeacher: string
): boolean {
  if (!normalizedTeacher) return false;
  if (normalizeSearchText(detail.teacher).includes(normalizedTeacher)) return true;
  if (normalizeSearchText(detail.reservedBy).includes(normalizedTeacher)) return true;
  return (detail.teachers ?? []).some(
    (t) =>
      normalizeSearchText(t.fullName).includes(normalizedTeacher) ||
      normalizeSearchText(t.code).includes(normalizedTeacher)
  );
}

function detailMatchesSubject(
  detail: PeriodDetail,
  normalizedSubject: string
): boolean {
  if (!normalizedSubject) return false;
  return (
    normalizeSearchText(detail.subject).includes(normalizedSubject) ||
    normalizeSearchText(detail.subjectAlt).includes(normalizedSubject) ||
    normalizeSearchText(detail.group).includes(normalizedSubject)
  );
}

function truncateToWidth(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let trimmed = text;
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}…`;
}

function getSlotColor(
  room: RoomDaySchedule,
  slotIdx: number,
  normalizedSubject: string,
  normalizedTeacher: string
): string {
  if (room.slots[slotIdx] === 'free') return '#ffffff';
  const slot = TIME_SLOTS[slotIdx];
  const details = room.periods.filter(
    (p) => p.startTime < slot.endTime && p.endTime > slot.startTime
  );
  const subjMatch =
    normalizedSubject.length > 0 &&
    details.some((d) => detailMatchesSubject(d, normalizedSubject));
  const teachMatch =
    normalizedTeacher.length > 0 &&
    details.some((d) => detailMatchesTeacher(d, normalizedTeacher));

  if (subjMatch) return '#059669';
  if (teachMatch) return '#2563eb';
  return '#dc2626';
}

interface RenderSectionData {
  title: string;
  subtitle: string;
  footerRight: string;
  firstColHeader: string;
  isSpecial: boolean;
  repeatAfterRoomName: string | null;
  rows: Array<{ label: string; tag?: string; room: RoomDaySchedule }>;
}

export async function exportPrintJobAsImage(params: {
  config: PrintJobConfig;
  grids: GridDaySchedule[];
  dateIso: string;
  subjectQuery: string;
  teacherQuery: string;
  styleOptions: PrintStyleOptions;
}): Promise<void> {
  const { config, grids, dateIso, subjectQuery, teacherQuery, styleOptions } =
    params;

  if (document.fonts?.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Proceed even if font readiness rejects
    }
  }

  const dateHeader = formatWebUntisDayHeader(dateIso);
  const normalizedSubject = normalizeSearchText(subjectQuery);
  const normalizedTeacher = normalizeSearchText(teacherQuery);
  const fontFamily = getFontOption(styleOptions.fontId).cssFamily;

  const sections: RenderSectionData[] = [];
  let filenameSlug = 'horarios';

  if (config.mode === 'buildings') {
    const targetGrids = grids.filter((g) => config.gridIds.includes(g.id));
    if (targetGrids.length === 0) return;

    filenameSlug =
      targetGrids.length === 1 ? targetGrids[0].id : 'bloques-eib306';

    for (const grid of targetGrids) {
      sections.push({
        title: `${SCHOOL_INFO.university} · ${SCHOOL_INFO.name} (Centro ${SCHOOL_INFO.centerCode}) — ${grid.title}`,
        subtitle: `${grid.subtitle} · ${grid.rooms.length} ${
          grid.isSpecial ? 'espacios' : 'aulas'
        } · Fuente: ehu.webuntis.com`,
        footerRight: `Horario 08:00–21:00 · Centro ${SCHOOL_INFO.centerCode}`,
        firstColHeader: grid.isSpecial ? 'Espacios' : 'Aulas',
        isSpecial: grid.isSpecial,
        repeatAfterRoomName: grid.id === 'modulo-i' ? 'P3I9A_B63' : null,
        rows: grid.rooms.map((room) => ({
          label: room.name,
          room,
        })),
      });
    }
  } else {
    const nameSet = new Set(config.roomNames);
    const seen = new Set<string>();
    const rows: Array<{ label: string; tag?: string; room: RoomDaySchedule }> =
      [];
    let hasSpecial = false;

    for (const g of grids) {
      for (const r of g.rooms) {
        if (nameSet.has(r.name) && !seen.has(r.name)) {
          seen.add(r.name);
          rows.push({ label: r.name, tag: g.shortLabel, room: r });
          if (g.isSpecial) hasSpecial = true;
        }
      }
    }

    if (rows.length === 0) return;

    filenameSlug = 'sumario-aulas';
    const totalOccupied = rows.reduce(
      (acc, item) => acc + item.room.occupiedSlotsCount,
      0
    );
    const totalPossible = rows.length * TIME_SLOTS.length;
    const avgPct =
      totalPossible > 0 ? Math.round((totalOccupied / totalPossible) * 100) : 0;

    sections.push({
      title: `${SCHOOL_INFO.university} · ${SCHOOL_INFO.name} (Centro ${SCHOOL_INFO.centerCode}) — Sumario de Aulas Seleccionadas`,
      subtitle: `${rows.length} ${
        rows.length === 1 ? 'aula seleccionada' : 'aulas seleccionadas'
      } · ${totalOccupied} franjas ocupadas (${avgPct}% ocupación media) · Fuente: ehu.webuntis.com`,
      footerRight: `Sumario personalizado · Centro ${SCHOOL_INFO.centerCode}`,
      firstColHeader: 'Aula / Bloque',
      isSpecial: hasSpecial,
      repeatAfterRoomName: null,
      rows,
    });
  }

  const isPortrait = styleOptions.orientation === 'portrait';
  const pageWidth = isPortrait ? 920 : 1360;
  const padX = isPortrait ? 28 : 36;
  const padY = isPortrait ? 26 : 32;
  const contentWidth = pageWidth - padX * 2;

  const fontScale = styleOptions.fontSizePt / 9.5;
  const titleFontSize = Math.round(
    (isPortrait ? 14 : 16) * Math.min(1.2, Math.max(0.85, fontScale))
  );
  const subtitleFontSize = Math.round(
    (isPortrait ? 10 : 11.5) * Math.min(1.2, Math.max(0.85, fontScale))
  );
  const roomFontSize = Math.round(
    (isPortrait ? 10 : 11.5) * Math.min(1.3, Math.max(0.8, fontScale))
  );
  const timeFontSize = Math.round(
    (isPortrait ? 9 : 10.5) * Math.min(1.2, Math.max(0.8, fontScale))
  );

  const rowHeight = Math.max(18, styleOptions.cellHeightPx);
  const topDateHeaderH = 24;
  const timeSlotsHeaderH = 28;
  const sectionHeaderH = 44;
  const legendRowH = 28;
  const sectionGap = 34;

  // Calculate total canvas height cleanly before drawing
  let totalHeight = padY * 2;
  sections.forEach((sec, idx) => {
    const hasRepeat =
      sec.repeatAfterRoomName !== null &&
      sec.rows.some(
        (r, i) => r.label === sec.repeatAfterRoomName && i < sec.rows.length - 1
      );
    totalHeight +=
      sectionHeaderH +
      topDateHeaderH +
      timeSlotsHeaderH +
      sec.rows.length * rowHeight +
      (hasRepeat ? timeSlotsHeaderH : 0) +
      legendRowH;
    if (idx < sections.length - 1) totalHeight += sectionGap;
  });

  const dpr = 2; // Crisp 2x Retina PNG
  const canvas = document.createElement('canvas');
  canvas.width = pageWidth * dpr;
  canvas.height = totalHeight * dpr;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pageWidth, totalHeight);

  let cursorY = padY;

  for (let secIdx = 0; secIdx < sections.length; secIdx++) {
    const sec = sections[secIdx];
    const baseColW = sec.isSpecial
      ? Math.max(165, styleOptions.roomColWidthPx + 48)
      : Math.max(104, styleOptions.roomColWidthPx);
    const roomColW = isPortrait
      ? Math.min(baseColW, sec.isSpecial ? 148 : 104)
      : Math.min(baseColW, 240);
    const slotW = (contentWidth - roomColW) / TIME_SLOTS.length;

    // 1. Section Title & Date Header
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 ${titleFontSize}px ${fontFamily}`;
    const maxTitleW = contentWidth - 135;
    ctx.fillText(truncateToWidth(ctx, sec.title, maxTitleW), padX, cursorY + 15);

    ctx.textAlign = 'right';
    ctx.font = `600 ${titleFontSize - 1}px ${fontFamily}`;
    ctx.fillText(dateHeader, padX + contentWidth, cursorY + 15);
    ctx.textAlign = 'left';

    ctx.fillStyle = '#475569';
    ctx.font = `400 ${subtitleFontSize}px ${fontFamily}`;
    ctx.fillText(
      truncateToWidth(ctx, sec.subtitle, contentWidth),
      padX,
      cursorY + 32
    );

    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX, cursorY + 38);
    ctx.lineTo(padX + contentWidth, cursorY + 38);
    ctx.stroke();

    cursorY += sectionHeaderH;
    const tableTopY = cursorY;

    // 2. Main Table Header
    // Room header cell spanning 2 header rows
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(padX, cursorY, roomColW, topDateHeaderH + timeSlotsHeaderH);

    // Date bar over 26 time slots
    ctx.fillRect(
      padX + roomColW,
      cursorY,
      contentWidth - roomColW,
      topDateHeaderH
    );

    // Time slot headers row
    ctx.fillRect(
      padX + roomColW,
      cursorY + topDateHeaderH,
      contentWidth - roomColW,
      timeSlotsHeaderH
    );

    // Header labels
    ctx.fillStyle = '#334155';
    ctx.font = `600 ${roomFontSize}px ${fontFamily}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(
      sec.firstColHeader,
      padX + 7,
      cursorY + (topDateHeaderH + timeSlotsHeaderH) / 2
    );

    ctx.textAlign = 'center';
    ctx.font = `600 ${subtitleFontSize}px ${fontFamily}`;
    ctx.fillText(
      dateHeader,
      padX + roomColW + (contentWidth - roomColW) / 2,
      cursorY + topDateHeaderH / 2
    );

    const drawTimeHeadersRow = (yTop: number, includeRoomLabel: boolean) => {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(padX, yTop, contentWidth, timeSlotsHeaderH);

      if (includeRoomLabel) {
        ctx.fillStyle = '#334155';
        ctx.font = `600 ${roomFontSize}px ${fontFamily}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          sec.firstColHeader,
          padX + 7,
          yTop + timeSlotsHeaderH / 2
        );
      }

      ctx.fillStyle = '#334155';
      ctx.font = `600 ${timeFontSize}px ${fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const slot of TIME_SLOTS) {
        const cx = padX + roomColW + slot.index * slotW + slotW / 2;
        ctx.fillText(slot.hour, cx, yTop + timeSlotsHeaderH * 0.33);
        ctx.fillText(slot.minute, cx, yTop + timeSlotsHeaderH * 0.72);
      }

      // Draw row borders
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1;
      ctx.strokeRect(padX, yTop, contentWidth, timeSlotsHeaderH);
      ctx.beginPath();
      ctx.moveTo(padX + roomColW, yTop);
      ctx.lineTo(padX + roomColW, yTop + timeSlotsHeaderH);
      for (let i = 1; i < TIME_SLOTS.length; i++) {
        const x = padX + roomColW + i * slotW;
        ctx.moveTo(x, yTop);
        ctx.lineTo(x, yTop + timeSlotsHeaderH);
      }
      ctx.stroke();
    };

    drawTimeHeadersRow(cursorY + topDateHeaderH, false);

    // Outer & date header borders for top 2 rows
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1;
    ctx.strokeRect(padX, tableTopY, contentWidth, topDateHeaderH + timeSlotsHeaderH);
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.moveTo(padX + roomColW, tableTopY);
    ctx.lineTo(padX + roomColW, tableTopY + topDateHeaderH);
    ctx.stroke();

    cursorY += topDateHeaderH + timeSlotsHeaderH;

    // 3. Body Rows (+ optional repeated schedule row after P3I9A_B63 in Módulo I)
    for (let rIdx = 0; rIdx < sec.rows.length; rIdx++) {
      const item = sec.rows[rIdx];

      // Room cell background
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(padX, cursorY, roomColW, rowHeight);

      // Slot cells
      for (const slot of TIME_SLOTS) {
        const x = padX + roomColW + slot.index * slotW;
        ctx.fillStyle = getSlotColor(
          item.room,
          slot.index,
          normalizedSubject,
          normalizedTeacher
        );
        ctx.fillRect(x, cursorY, slotW, rowHeight);
      }

      // Room label + optional tag in summary mode
      ctx.textBaseline = 'middle';
      let tagWidth = 0;
      if (item.tag) {
        ctx.font = `400 ${Math.max(8, roomFontSize - 2)}px ${fontFamily}`;
        ctx.fillStyle = '#64748b';
        ctx.textAlign = 'right';
        tagWidth = ctx.measureText(item.tag).width + 6;
        ctx.fillText(
          item.tag,
          padX + roomColW - 6,
          cursorY + rowHeight / 2
        );
      }

      ctx.font = `500 ${roomFontSize}px ${fontFamily}`;
      ctx.fillStyle = '#1e293b';
      ctx.textAlign = 'left';
      const maxLabelW = roomColW - 12 - tagWidth;
      ctx.fillText(
        truncateToWidth(ctx, item.label, maxLabelW),
        padX + 6,
        cursorY + rowHeight / 2
      );

      // Row gridlines
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1;
      ctx.strokeRect(padX, cursorY, contentWidth, rowHeight);
      ctx.beginPath();
      ctx.moveTo(padX + roomColW, cursorY);
      ctx.lineTo(padX + roomColW, cursorY + rowHeight);
      for (let i = 1; i < TIME_SLOTS.length; i++) {
        const x = padX + roomColW + i * slotW;
        ctx.moveTo(x, cursorY);
        ctx.lineTo(x, cursorY + rowHeight);
      }
      ctx.stroke();

      cursorY += rowHeight;

      // Repeat time schedule row right after P3I9A_B63 in Módulo I
      if (
        sec.repeatAfterRoomName &&
        item.label === sec.repeatAfterRoomName &&
        rIdx < sec.rows.length - 1
      ) {
        drawTimeHeadersRow(cursorY, true);
        cursorY += timeSlotsHeaderH;
      }
    }

    // 4. Legend & Footer Row
    const legendY = cursorY + 16;
    let lx = padX;
    ctx.font = `400 ${subtitleFontSize}px ${fontFamily}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    const drawLegendChip = (fill: string, stroke: string, label: string) => {
      ctx.fillStyle = fill;
      ctx.fillRect(lx, legendY - 5, 13, 10);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(lx, legendY - 5, 13, 10);
      lx += 18;
      ctx.fillStyle = '#475569';
      ctx.fillText(label, lx, legendY);
      lx += ctx.measureText(label).width + 16;
    };

    if (normalizedSubject) {
      drawLegendChip('#059669', '#047857', `Asignatura: ${subjectQuery.trim()}`);
    }
    if (normalizedTeacher) {
      drawLegendChip('#2563eb', '#1d4ed8', `Profesorado: ${teacherQuery.trim()}`);
    }
    drawLegendChip('#dc2626', '#b91c1c', 'Franja ocupada');
    drawLegendChip('#ffffff', '#94a3b8', 'Franja libre');

    ctx.fillStyle = '#475569';
    ctx.textAlign = 'right';
    ctx.fillText(sec.footerRight, padX + contentWidth, legendY);
    ctx.textAlign = 'left';

    cursorY += legendRowH + (secIdx < sections.length - 1 ? sectionGap : 0);
  }

  await new Promise<void>((resolve) => {
    const triggerDownload = (href: string, revokeAfter: boolean) => {
      const link = document.createElement('a');
      link.href = href;
      link.download = `eib306-${filenameSlug}-${dateIso}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      if (revokeAfter) {
        window.setTimeout(() => URL.revokeObjectURL(href), 1500);
      }
      resolve();
    };

    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => {
        if (blob) {
          const url = URL.createObjectURL(blob);
          triggerDownload(url, true);
          return;
        }
        try {
          triggerDownload(canvas.toDataURL('image/png'), false);
        } catch {
          resolve();
        }
      }, 'image/png');
    } else {
      try {
        triggerDownload(canvas.toDataURL('image/png'), false);
      } catch {
        resolve();
      }
    }
  });
}
