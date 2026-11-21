/** Office and OpenDocument formats: the container each is stored in and the type its extension names. */
export const CONTAINER_DOCUMENT_TYPES: Record<string, { container: 'zip' | 'ole'; mime: string }> = {
  docx: { container: 'zip', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { container: 'zip', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pptx: { container: 'zip', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  odt: { container: 'zip', mime: 'application/vnd.oasis.opendocument.text' },
  ods: { container: 'zip', mime: 'application/vnd.oasis.opendocument.spreadsheet' },
  odp: { container: 'zip', mime: 'application/vnd.oasis.opendocument.presentation' },
  doc: { container: 'ole', mime: 'application/msword' },
  xls: { container: 'ole', mime: 'application/vnd.ms-excel' },
  ppt: { container: 'ole', mime: 'application/vnd.ms-powerpoint' }
}

const CONTAINERS = new Set(['application/zip', 'application/x-zip-compressed', 'application/x-ole-storage', 'application/octet-stream'])

/**
 * What an attachment card says about a file's type: the extension of a known document (DOCX, XLSX, ODT …) whenever the
 * stored type is a container or one of the long document types, else the stored type. Cards stored before 21 Nov carry
 * application/zip for Office files and show the right type too.
 */
export function attachmentTypeLabel(fileName: string, mime?: string): string | undefined {
  const extension = fileName.split('.').pop()?.toLowerCase() ?? ''
  const known = CONTAINER_DOCUMENT_TYPES[extension]
  if (known && (!mime || CONTAINERS.has(mime) || mime === known.mime)) return extension.toUpperCase()
  if (extension === 'pdf' && (!mime || mime === 'application/pdf')) return 'PDF'
  return mime
}

/** Whether the card shows a document glyph: an Office, OpenDocument or PDF file, by its extension or type. */
export const isDocument = (fileName: string, mime?: string): boolean => Boolean(CONTAINER_DOCUMENT_TYPES[fileName.split('.').pop()?.toLowerCase() ?? '']) || mime === 'application/pdf' || /\.pdf$/i.test(fileName)
