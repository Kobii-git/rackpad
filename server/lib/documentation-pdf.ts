import { requiredString, ValidationError } from "./validation.js";

export const MAX_DOCUMENTATION_PDF_BYTES = 6 * 1024 * 1024;
export const MAX_DOCUMENTATION_PDF_BASE64 = Math.ceil(MAX_DOCUMENTATION_PDF_BYTES / 3) * 4;

export function validateDocumentationPdf(row: Record<string, unknown>) {
  const fileName = requiredString(row, "fileName", { maxLength: 180 });
  if (!/\.pdf$/i.test(fileName) || /[\p{Cs}\p{Cc}/\\]/u.test(fileName)) {
    throw new ValidationError("Invalid PDF filename.", 422);
  }

  const dataBase64 = requiredString(row, "dataBase64", {
    maxLength: MAX_DOCUMENTATION_PDF_BASE64,
  });
  const data = Buffer.from(dataBase64, "base64");
  if (
    data.length > MAX_DOCUMENTATION_PDF_BYTES ||
    data.toString("base64") !== dataBase64 ||
    !data.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
    !data.subarray(-1024).includes("%%EOF")
  ) {
    throw new ValidationError("Invalid PDF attachment.", 422);
  }
  return { fileName, dataBase64, byteLength: data.length };
}

export function pdfDownloadDisposition(fileName: string) {
  const encoded = encodeURIComponent(fileName.replace(/\p{Cs}/gu, "\uFFFD")).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="document.pdf"; filename*=UTF-8''${encoded}`;
}
