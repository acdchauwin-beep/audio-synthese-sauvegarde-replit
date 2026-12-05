import { buildDocx, DOCX_MIME, docxFileName } from '@/lib/docx-export';
import type { ExportInput } from '@/lib/document-model';
import { buildPdf, PDF_MIME, pdfFileName } from '@/lib/pdf-export';

// Export de la synthèse en vrai fichier Word (.docx) ou en PDF A4, générés directement sur l'appareil.

export type { ExportInput } from '@/lib/document-model';
export { fileBaseName } from '@/lib/document-model';

function save(bytes: Uint8Array, mime: string, fileName: string) {
  const blob = new Blob([bytes as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function downloadWord(input: ExportInput) {
  save(buildDocx(input), DOCX_MIME, docxFileName(input.title));
}

export function downloadPdf(input: ExportInput) {
  save(buildPdf(input), PDF_MIME, pdfFileName(input.title));
}
