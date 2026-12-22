/* =====================================================================
   PREP GUIDE STICKY NOTES — PURE-JS VECTOR PDF 1.4 GENERATOR
   - Zero external dependencies (instant, synchronous, works offline & in iOS PWA)
   - Renders ONLY cut-out sticky notes: full step text, scaled ingredients,
     and recipe name anchored at the bottom of every note.
   ===================================================================== */

// US Letter in points (8.5" x 11")
const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN_X = 28;
const MARGIN_Y = 28;
const COLS = 3;
const COL_GAP = 12;
const ROW_GAP = 12;
const CARD_W = (PAGE_W - MARGIN_X * 2 - COL_GAP * (COLS - 1)) / COLS;
const PAD_X = 10;
const PAD_TOP = 10;
const PAD_BOTTOM = 8;
const ACCENT_H = 4.5;
const MIN_CARD_H = 128;

// Approximate Helvetica character width multipliers (per 1pt font size)
const WIDE_CHARS = new Set(["W", "M", "m", "w", "@", "%", "&"]);
const NARROW_CHARS = new Set(["i", "l", "I", "j", "t", "f", "r", "1", ".", ",", ":", ";", "!", "|", "'", "`", "(", ")", "[", "]", " "]);

function charWidthRatio(ch, isBold) {
  let r = 0.54;
  if (ch === " ") r = 0.28;
  else if (NARROW_CHARS.has(ch)) r = 0.30;
  else if (WIDE_CHARS.has(ch)) r = 0.80;
  else if (ch >= "A" && ch <= "Z") r = 0.68;
  else if (ch >= "0" && ch <= "9") r = 0.56;
  return isBold ? r * 1.05 : r;
}

function measureTextWidth(text, fontSize, isBold = false) {
  let w = 0;
  for (let i = 0; i < text.length; i++) {
    w += charWidthRatio(text[i], isBold) * fontSize;
  }
  return w;
}

/**
 * Normalizes Unicode text to WinAnsi-safe ASCII/Latin-1 bytes so standard
 * PDF Helvetica fonts render cleanly without garbled characters or missing glyphs.
 */
function sanitizeForWinAnsi(raw) {
  const s = String(raw || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2013/g, "-")
    .replace(/\u2014/g, "--")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "-")
    .replace(/\u00A0/g, " ")
    .replace(/\u2153/g, "1/3")
    .replace(/\u2154/g, "2/3")
    .replace(/\u215B/g, "1/8")
    .replace(/\u215C/g, "3/8")
    .replace(/\u215D/g, "5/8")
    .replace(/\u215E/g, "7/8");

  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 10 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
      out += s[i];
    }
  }
  return out.replace(/[ \t]+/g, " ").trim();
}

/**
 * Encodes a WinAnsi string as a PDF literal string `(...)`, escaping
 * special PDF syntax characters and using octal escapes for bytes >= 128.
 */
function pdfStringLiteral(text) {
  const clean = sanitizeForWinAnsi(text);
  let out = "(";
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code === 40 || code === 41 || code === 92) {
      out += "\\" + clean[i];
    } else if (code >= 128 && code <= 255) {
      out += "\\" + code.toString(8).padStart(3, "0");
    } else if (code >= 32 && code <= 126) {
      out += clean[i];
    }
  }
  out += ")";
  return out;
}

/**
 * Wraps text into lines that fit within `maxWidth` points.
 * Preserves explicit newlines and breaks long unspaced tokens cleanly.
 */
function wrapText(rawText, maxWidth, fontSize, isBold = false) {
  const clean = sanitizeForWinAnsi(rawText);
  if (!clean) return [];

  const paragraphs = clean.split("\n");
  const lines = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      continue;
    }

    const words = trimmed.split(/\s+/);
    let current = "";

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (measureTextWidth(candidate, fontSize, isBold) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        if (measureTextWidth(word, fontSize, isBold) <= maxWidth) {
          current = word;
        } else {
          // Break oversized single token
          let chunk = "";
          for (let i = 0; i < word.length; i++) {
            const next = chunk + word[i];
            if (chunk && measureTextWidth(next, fontSize, isBold) > maxWidth) {
              lines.push(chunk);
              chunk = word[i];
            } else {
              chunk = next;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
  }

  return lines;
}

function hexToRgb01(hex, fallback = [0.2, 0.25, 0.33]) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [
    ((n >> 16) & 255) / 255,
    ((n >> 8) & 255) / 255,
    (n & 255) / 255
  ];
}

function rgbFill(rgb) {
  return `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} rg`;
}

function rgbStroke(rgb) {
  return `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} RG`;
}

function mixRgb(rgb, target, amount) {
  return [
    rgb[0] + (target[0] - rgb[0]) * amount,
    rgb[1] + (target[1] - rgb[1]) * amount,
    rgb[2] + (target[2] - rgb[2]) * amount
  ];
}

function measureNoteLayout(note) {
  const innerW = CARD_W - PAD_X * 2;
  const headerFontSize = 8.5;
  const bodyFontSize = 9.0;
  const bodyLineH = 12.2;
  const ingFontSize = 7.6;
  const ingLineH = 10.2;
  const recipeFontSize = 8.5;
  const recipeLineH = 11.2;

  const headerH = 14;
  const bodyLines = wrapText(note.fullStep || note.stationLabel || "", innerW, bodyFontSize, false);
  const ingLines = note.ingredientsText
    ? wrapText(note.ingredientsText, innerW, ingFontSize, false)
    : [];
  const recipeLines = wrapText(note.recipeName || "", innerW, recipeFontSize, true);

  const bodyH = bodyLines.length * bodyLineH;
  const ingGap = ingLines.length ? 5 : 0;
  const ingH = ingLines.length * ingLineH;
  const footerDividerGap = 8;
  const footerPadTop = 6;
  const recipeH = Math.max(recipeLineH, recipeLines.length * recipeLineH);

  const naturalH =
    ACCENT_H +
    PAD_TOP +
    headerH +
    6 +
    bodyH +
    ingGap +
    ingH +
    footerDividerGap +
    footerPadTop +
    recipeH +
    PAD_BOTTOM;

  return {
    note,
    headerFontSize,
    bodyFontSize,
    bodyLineH,
    ingFontSize,
    ingLineH,
    recipeFontSize,
    recipeLineH,
    headerH,
    bodyLines,
    ingLines,
    recipeLines,
    footerHeight: footerPadTop + recipeH + PAD_BOTTOM,
    naturalH: Math.max(MIN_CARD_H, Math.ceil(naturalH))
  };
}

function renderCardCommands(layout, x, topY, cardH) {
  const cmds = [];
  const bottomY = topY - cardH;
  const innerX = x + PAD_X;

  const bgRgb = hexToRgb01(layout.note.bg, [0.996, 0.953, 0.78]);
  const accentRgb = hexToRgb01(layout.note.color, [0.58, 0.64, 0.72]);
  const textAccentRgb = hexToRgb01(layout.note.text, [0.12, 0.16, 0.23]);
  const bodyRgb = [0.06, 0.09, 0.16];
  const ingRgb = [0.22, 0.28, 0.36];
  const borderRgb = mixRgb(accentRgb, [0.45, 0.5, 0.58], 0.35);
  const dividerRgb = mixRgb(accentRgb, [1, 1, 1], 0.55);

  // 1. Sticky note background fill
  cmds.push("q");
  cmds.push(rgbFill(bgRgb));
  cmds.push(`${x.toFixed(2)} ${bottomY.toFixed(2)} ${CARD_W.toFixed(2)} ${cardH.toFixed(2)} re f`);

  // 2. Top colored accent bar
  cmds.push(rgbFill(accentRgb));
  cmds.push(`${x.toFixed(2)} ${(topY - ACCENT_H).toFixed(2)} ${CARD_W.toFixed(2)} ${ACCENT_H.toFixed(2)} re f`);

  // 3. Dashed cut-out border around the sticky note
  cmds.push(rgbStroke(borderRgb));
  cmds.push("0.75 w");
  cmds.push("[3 2] 0 d");
  cmds.push(`${x.toFixed(2)} ${bottomY.toFixed(2)} ${CARD_W.toFixed(2)} ${cardH.toFixed(2)} re S`);
  cmds.push("[] 0 d");

  // 4. Header: Step # + Action Label (left) & Duration (right)
  const headerBaselineY = topY - ACCENT_H - PAD_TOP - layout.headerFontSize + 1;
  const stepPrefix = layout.note.stepNum ? `#${layout.note.stepNum}  ` : "";
  const actionTitle = `${stepPrefix}${String(layout.note.stationLabel || "").toUpperCase()}`;
  const durText = sanitizeForWinAnsi(layout.note.durationText || "");

  cmds.push("BT");
  cmds.push(rgbFill(textAccentRgb));
  cmds.push(`/F2 ${layout.headerFontSize} Tf`);
  cmds.push(`1 0 0 1 ${innerX.toFixed(2)} ${headerBaselineY.toFixed(2)} Tm`);
  cmds.push(`${pdfStringLiteral(actionTitle)} Tj`);
  cmds.push("ET");

  if (durText) {
    const durW = measureTextWidth(durText, 8.0, true);
    const durX = x + CARD_W - PAD_X - durW;
    cmds.push("BT");
    cmds.push(rgbFill(textAccentRgb));
    cmds.push("/F2 8.0 Tf");
    cmds.push(`1 0 0 1 ${durX.toFixed(2)} ${headerBaselineY.toFixed(2)} Tm`);
    cmds.push(`${pdfStringLiteral(durText)} Tj`);
    cmds.push("ET");
  }

  // 5. Full step body lines
  let curY = topY - ACCENT_H - PAD_TOP - layout.headerH - 6 - layout.bodyFontSize + 1;
  if (layout.bodyLines.length) {
    cmds.push("BT");
    cmds.push(rgbFill(bodyRgb));
    cmds.push(`/F1 ${layout.bodyFontSize} Tf`);
    for (const line of layout.bodyLines) {
      if (line) {
        cmds.push(`1 0 0 1 ${innerX.toFixed(2)} ${curY.toFixed(2)} Tm`);
        cmds.push(`${pdfStringLiteral(line)} Tj`);
      }
      curY -= layout.bodyLineH;
    }
    cmds.push("ET");
  }

  // 6. Scaled ingredients (if any)
  if (layout.ingLines.length) {
    curY -= 4;
    cmds.push("BT");
    cmds.push(rgbFill(ingRgb));
    cmds.push(`/F1 ${layout.ingFontSize} Tf`);
    for (const line of layout.ingLines) {
      if (line) {
        cmds.push(`1 0 0 1 ${innerX.toFixed(2)} ${curY.toFixed(2)} Tm`);
        cmds.push(`${pdfStringLiteral(line)} Tj`);
      }
      curY -= layout.ingLineH;
    }
    cmds.push("ET");
  }

  // 7. Bottom footer divider + Recipe Name anchored at the bottom of the sticky note
  const dividerY = bottomY + layout.footerHeight;
  cmds.push(rgbStroke(dividerRgb));
  cmds.push("0.6 w");
  cmds.push(`${innerX.toFixed(2)} ${dividerY.toFixed(2)} m ${(x + CARD_W - PAD_X).toFixed(2)} ${dividerY.toFixed(2)} l S`);

  if (layout.recipeLines.length) {
    let recY = dividerY - 6 - layout.recipeFontSize + 1;
    cmds.push("BT");
    cmds.push(rgbFill(textAccentRgb));
    cmds.push(`/F2 ${layout.recipeFontSize} Tf`);
    for (const line of layout.recipeLines) {
      if (line) {
        cmds.push(`1 0 0 1 ${innerX.toFixed(2)} ${recY.toFixed(2)} Tm`);
        cmds.push(`${pdfStringLiteral(line)} Tj`);
      }
      recY -= layout.recipeLineH;
    }
    cmds.push("ET");
  }

  cmds.push("Q");
  return cmds.join("\n");
}

/**
 * Assembles a valid PDF 1.4 binary Uint8Array from an array of page content streams.
 */
function buildPdfBytes(pageStreams) {
  const encoder = new TextEncoder();
  const chunks = [];
  let byteOffset = 0;

  const pushStr = (str) => {
    const bytes = encoder.encode(str);
    chunks.push(bytes);
    byteOffset += bytes.length;
  };

  const pushRawBytes = (bytes) => {
    chunks.push(bytes);
    byteOffset += bytes.length;
  };

  // PDF Header with binary comment marker
  pushStr("%PDF-1.4\n");
  pushRawBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object numbering:
  // 1: Catalog
  // 2: Pages
  // 3: Font /F1 Helvetica
  // 4: Font /F2 Helvetica-Bold
  // For each page i: (5 + 2*i) = Page object, (6 + 2*i) = Content stream object
  const totalObjects = 4 + pageStreams.length * 2;
  const offsets = new Array(totalObjects + 1).fill(0);

  const beginObj = (id) => {
    offsets[id] = byteOffset;
    pushStr(`${id} 0 obj\n`);
  };

  const endObj = () => {
    pushStr("endobj\n");
  };

  const pageObjIds = pageStreams.map((_, i) => 5 + i * 2);

  // 1: Catalog
  beginObj(1);
  pushStr("<< /Type /Catalog /Pages 2 0 R >>\n");
  endObj();

  // 2: Pages
  beginObj(2);
  pushStr(`<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageObjIds.length} >>\n`);
  endObj();

  // 3: Helvetica Regular
  beginObj(3);
  pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\n");
  endObj();

  // 4: Helvetica Bold
  beginObj(4);
  pushStr("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\n");
  endObj();

  // Page & Content objects
  pageStreams.forEach((streamStr, i) => {
    const pageId = 5 + i * 2;
    const contentId = 6 + i * 2;
    const streamBytes = encoder.encode(streamStr);

    beginObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> ` +
      `/Contents ${contentId} 0 R >>\n`
    );
    endObj();

    beginObj(contentId);
    pushStr(`<< /Length ${streamBytes.length} >>\nstream\n`);
    pushRawBytes(streamBytes);
    pushStr("\nendstream\n");
    endObj();
  });

  // Cross-reference table
  const xrefOffset = byteOffset;
  pushStr(`xref\n0 ${totalObjects + 1}\n`);
  pushStr("0000000000 65535 f \n");
  for (let id = 1; id <= totalObjects; id++) {
    pushStr(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }

  pushStr(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const merged = new Uint8Array(byteOffset);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.length;
  }
  return merged;
}

/**
 * Generates a shareable PDF Blob containing ONLY the Prep Guide sticky notes.
 * @param {Array<{
 *   stepNum: number,
 *   stationLabel: string,
 *   color: string,
 *   bg: string,
 *   text: string,
 *   durationText: string,
 *   fullStep: string,
 *   ingredientsText?: string,
 *   recipeName: string
 * }>} notes
 * @returns {Blob}
 */
export function buildStickyNotesPdfBlob(notes) {
  const layouts = (Array.isArray(notes) ? notes : []).map(measureNoteLayout);
  const pages = [];
  let currentPageCmds = [];
  let cursorY = PAGE_H - MARGIN_Y;
  const maxUsableH = PAGE_H - MARGIN_Y * 2;

  for (let i = 0; i < layouts.length; i += COLS) {
    const row = layouts.slice(i, i + COLS);
    const rowH = Math.min(maxUsableH, Math.max(...row.map(l => l.naturalH)));

    if (currentPageCmds.length > 0 && cursorY - rowH < MARGIN_Y) {
      pages.push(currentPageCmds.join("\n"));
      currentPageCmds = [];
      cursorY = PAGE_H - MARGIN_Y;
    }

    row.forEach((layout, colIdx) => {
      const x = MARGIN_X + colIdx * (CARD_W + COL_GAP);
      currentPageCmds.push(renderCardCommands(layout, x, cursorY, rowH));
    });

    cursorY -= rowH + ROW_GAP;
  }

  if (currentPageCmds.length > 0 || pages.length === 0) {
    pages.push(currentPageCmds.join("\n"));
  }

  const pdfBytes = buildPdfBytes(pages);
  return new Blob([pdfBytes], { type: "application/pdf" });
}
