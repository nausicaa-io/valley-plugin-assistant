// Small synthetic Office and OpenDocument files, written in the test: a zip writer (stored or deflated entries) and
// the minimum parts each format needs, with headings, lists, tables, several sheets or slides and non-ASCII text.
import { deflateRawSync } from 'node:zlib'

const encoder = new TextEncoder()
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export interface ZipEntry { name: string; data: string | Uint8Array; store?: boolean; declaredSize?: number }

/** A zip archive; `declaredSize` writes a false uncompressed size into the headers (a lying zip bomb). */
export function zip(entries: ZipEntry[]): Uint8Array {
  const locals: Uint8Array[] = [], centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const body = entry.store ? data : new Uint8Array(deflateRawSync(data))
    const name = encoder.encode(entry.name), crc = crc32(data), size = entry.declaredSize ?? data.length
    const local = new Uint8Array(30 + name.length), view = new DataView(local.buffer)
    view.setUint32(0, 0x04034b50, true); view.setUint16(4, 20, true); view.setUint16(6, 0x0800, true); view.setUint16(8, entry.store ? 0 : 8, true)
    view.setUint32(14, crc, true); view.setUint32(18, body.length, true); view.setUint32(22, size, true); view.setUint16(26, name.length, true)
    local.set(name, 30)
    const central = new Uint8Array(46 + name.length), cview = new DataView(central.buffer)
    cview.setUint32(0, 0x02014b50, true); cview.setUint16(4, 20, true); cview.setUint16(6, 20, true); cview.setUint16(8, 0x0800, true); cview.setUint16(10, entry.store ? 0 : 8, true)
    cview.setUint32(16, crc, true); cview.setUint32(20, body.length, true); cview.setUint32(24, size, true); cview.setUint16(28, name.length, true); cview.setUint32(42, offset, true)
    central.set(name, 46)
    locals.push(local, body); centrals.push(central)
    offset += local.length + body.length
  }
  const directory = centrals.reduce((sum, part) => sum + part.length, 0)
  const end = new Uint8Array(22), eview = new DataView(end.buffer)
  eview.setUint32(0, 0x06054b50, true); eview.setUint16(8, entries.length, true); eview.setUint16(10, entries.length, true); eview.setUint32(12, directory, true); eview.setUint32(16, offset, true)
  const parts = [...locals, ...centrals, end], out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

/** Word: a heading, paragraphs (one per `paragraphs` entry), a bulleted and a numbered list and a table. */
export function docx(options: { title?: string; paragraphs?: string[]; table?: string[][]; nested?: number } = {}): Uint8Array {
  const title = options.title ?? 'Farnbestand im Bergwald'
  const paragraphs = options.paragraphs ?? ['Die Zählung ergab 42 Farne; Grüße an das Team aus Zürich.', 'Moss & lichen were counted too.']
  const table = options.table ?? [['Fläche', 'Farne', 'Moos'], ['Nord', '12', 'viel'], ['Süd', '30', 'wenig']]
  const p = (text: string, style?: string, num?: { id: number; level: number }) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${num ? `<w:numPr><w:ilvl w:val="${num.level}"/><w:numId w:val="${num.id}"/></w:numPr>` : ''}</w:pPr><w:r><w:t xml:space="preserve">${escape(text)}</w:t></w:r></w:p>`
  const cell = (text: string) => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc>`
  let nestedTables = ''
  for (let depth = 0; depth < (options.nested ?? 0); depth++) nestedTables = `<w:tbl><w:tr><w:tc>${nestedTables || p(`Ebene ${depth}`)}${depth ? '' : ''}</w:tc></w:tr></w:tbl>`
  const body = [
    p(title, 'Heading1'),
    ...paragraphs.map(text => p(text)),
    p('Unterkapitel Ökologie', 'Heading2'),
    p('Erster Punkt: Wurmfarn', 'ListParagraph', { id: 1, level: 0 }),
    p('Zweiter Punkt: Straußenfarn', 'ListParagraph', { id: 1, level: 0 }),
    p('Schritt eins', 'ListParagraph', { id: 2, level: 0 }),
    p('Schritt zwei', 'ListParagraph', { id: 2, level: 0 }),
    `<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/></w:tblPr><w:tblGrid>${table[0].map(() => '<w:gridCol w:w="2000"/>').join('')}</w:tblGrid>${table.map(row => `<w:tr>${row.map(cell).join('')}</w:tr>`).join('')}</w:tbl>`,
    nestedTables ? nestedTables.replace(/<w:tc>/g, '<w:tc>').replace(/(<w:tc>)(<w:tbl>)/g, '$1<w:p/>$2') : '',
    p('Ende des Berichts.')
  ].join('')
  const style = (id: string, name: string, level?: number) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${level !== undefined ? `<w:pPr><w:outlineLvl w:val="${level}"/></w:pPr>` : ''}</w:style>`
  const numbering = `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`
  return zip([
    { name: '[Content_Types].xml', data: xml('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>') },
    { name: '_rels/.rels', data: xml('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { name: 'word/_rels/document.xml.rels', data: xml('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>') },
    { name: 'word/styles.xml', data: xml(`<w:styles ${W}>${style('Normal', 'Normal')}${style('Heading1', 'heading 1', 0)}${style('Heading2', 'heading 2', 1)}${style('ListParagraph', 'List Paragraph')}</w:styles>`) },
    { name: 'word/numbering.xml', data: xml(numbering) },
    { name: 'word/document.xml', data: xml(`<w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`) }
  ])
}

/** Excel: one sheet per entry of `sheets`, cells as shared strings or numbers. */
export function xlsx(sheets: Array<{ name: string; rows: Array<Array<string | number>> }> = [
  { name: 'Zählung', rows: [['Art', 'Anzahl', 'Ort'], ['Wurmfarn', 12, 'Nordhang'], ['Straußenfarn', 30, 'Bachufer'], ['Rippenfarn', 7, 'Gipfel ß']] },
  { name: 'Moose', rows: [['Moos', 'Fläche m²'], ['Torfmoos', 4.5], ['Widertonmoos', 2]] }
]): Uint8Array {
  const strings: string[] = []
  const index = (text: string) => { const at = strings.indexOf(text); if (at >= 0) return at; strings.push(text); return strings.length - 1 }
  const column = (n: number) => String.fromCharCode(65 + n)
  const sheet = (rows: Array<Array<string | number>>) => `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => typeof value === 'number' ? `<c r="${column(c)}${r + 1}"><v>${value}</v></c>` : `<c r="${column(c)}${r + 1}" t="s"><v>${index(value)}</v></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`
  const parts = sheets.map((value, n) => ({ name: `xl/worksheets/sheet${n + 1}.xml`, data: xml(sheet(value.rows)) }))
  return zip([
    { name: '[Content_Types].xml', data: xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${sheets.map((_, n) => `<Override PartName="/xl/worksheets/sheet${n + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`) },
    { name: '_rels/.rels', data: xml('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') },
    { name: 'xl/workbook.xml', data: xml(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((value, n) => `<sheet name="${escape(value.name)}" sheetId="${n + 1}" r:id="rId${n + 1}"/>`).join('')}</sheets></workbook>`) },
    { name: 'xl/_rels/workbook.xml.rels', data: xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, n) => `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`) },
    ...parts,
    { name: 'xl/sharedStrings.xml', data: xml(`<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map(text => `<si><t>${escape(text)}</t></si>`).join('')}</sst>`) }
  ])
}

/** PowerPoint: one slide per entry, a title and bullet lines. */
export function pptx(slides: Array<{ title: string; lines: string[] }> = [
  { title: 'Farne im Überblick', lines: ['Wurmfarn wächst im Schatten', 'Straußenfarn liebt Bachufer'] },
  { title: 'Nächste Schritte', lines: ['Zählung im Frühjahr wiederholen', 'Größe ß-Test: Maß'] }
]): Uint8Array {
  const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
  const shape = (id: number, type: string | null, paragraphs: string[]) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr>${type ? `<p:ph type="${type}"/>` : ''}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${paragraphs.map(text => `<a:p><a:r><a:t>${escape(text)}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`
  const slide = (value: { title: string; lines: string[] }) => xml(`<p:sld ${P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shape(2, 'title', [value.title])}${shape(3, 'body', value.lines)}</p:spTree></p:cSld></p:sld>`)
  return zip([
    { name: '[Content_Types].xml', data: xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${slides.map((_, n) => `<Override PartName="/ppt/slides/slide${n + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('')}</Types>`) },
    { name: '_rels/.rels', data: xml('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>') },
    { name: 'ppt/presentation.xml', data: xml(`<p:presentation ${P}><p:sldIdLst>${slides.map((_, n) => `<p:sldId id="${256 + n}" r:id="rId${n + 1}"/>`).join('')}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`) },
    { name: 'ppt/_rels/presentation.xml.rels', data: xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides.map((_, n) => `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n + 1}.xml"/>`).join('')}</Relationships>`) },
    ...slides.map((value, n) => ({ name: `ppt/slides/slide${n + 1}.xml`, data: slide(value) }))
  ])
}

const ODF = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" office:version="1.3"'
const MIME = { odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation' }

/** An OpenDocument package around `body` (the content of `office:body`). */
export function odf(kind: keyof typeof MIME, body: string, options: { styles?: string; automatic?: string; contentEntry?: Partial<ZipEntry> } = {}): Uint8Array {
  return zip([
    { name: 'mimetype', data: MIME[kind], store: true },
    { name: 'META-INF/manifest.xml', data: xml(`<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="${MIME[kind]}"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`) },
    { name: 'styles.xml', data: xml(`<office:document-styles ${ODF}><office:styles>${options.styles ?? ''}</office:styles></office:document-styles>`) },
    { name: 'content.xml', data: xml(`<office:document-content ${ODF}><office:automatic-styles>${options.automatic ?? ''}</office:automatic-styles><office:body>${body}</office:body></office:document-content>`), ...options.contentEntry }
  ])
}

export const odt = () => odf('odt', `<office:text>
  <text:h text:outline-level="1">Farnbestand im Bergwald</text:h>
  <text:p>Die Zählung ergab <text:span>42</text:span> Farne;<text:s text:c="3"/>Grüße aus Zürich &amp; Umgebung.<text:note text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>Gezählt im Mai.</text:p></text:note-body></text:note></text:p>
  <text:p>Mehr unter <text:a xlink:href="https://example.org/farne">der Übersicht</text:a>.</text:p>
  <text:h text:outline-level="2">Arten</text:h>
  <text:list text:style-name="L1"><text:list-item><text:p>Wurmfarn</text:p><text:list><text:list-item><text:p>Schattenform</text:p></text:list-item></text:list></text:list-item><text:list-item><text:p>Straußenfarn</text:p></text:list-item></text:list>
  <text:list text:style-name="L2"><text:list-item><text:p>Erst zählen</text:p></text:list-item><text:list-item><text:p>Dann messen</text:p></text:list-item></text:list>
  <table:table table:name="Flächen"><table:table-column table:number-columns-repeated="3"/><table:table-row><table:table-cell><text:p>Fläche</text:p></table:table-cell><table:table-cell><text:p>Farne</text:p></table:table-cell><table:table-cell><text:p>Notiz | Rand</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>Nord</text:p></table:table-cell><table:table-cell><text:p>12</text:p></table:table-cell><table:table-cell><text:p>feucht</text:p><text:p>schattig</text:p></table:table-cell></table:table-row></table:table>
</office:text>`, { automatic: '<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/><text:list-level-style-bullet text:level="2" text:bullet-char="◦"/></text:list-style><text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>' })

export const ods = (rowsRepeated = 1048570, columnsRepeated = 16380) => odf('ods', `<office:spreadsheet>
  <table:table table:name="Zählung"><table:table-row><table:table-cell office:value-type="string"><text:p>Art</text:p></table:table-cell><table:table-cell><text:p>Anzahl</text:p></table:table-cell><table:table-cell table:number-columns-repeated="${columnsRepeated}"/></table:table-row><table:table-row><table:table-cell><text:p>Wurmfarn</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="12"><text:p>12</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="${rowsRepeated}"><table:table-cell table:number-columns-repeated="${columnsRepeated}"/></table:table-row></table:table>
  <table:table table:name="Moose"><table:table-row><table:table-cell><text:p>Torfmoos</text:p></table:table-cell><table:table-cell><text:p>4,5 m²</text:p></table:table-cell></table:table-row></table:table>
  <table:table table:name="Leer"/>
</office:spreadsheet>`)

export const odp = () => odf('odp', `<office:presentation>
  <draw:page draw:name="page1"><draw:frame presentation:class="title"><draw:text-box><text:p>Farne im Überblick</text:p></draw:text-box></draw:frame><draw:frame><draw:text-box><text:list><text:list-item><text:p>Wurmfarn wächst im Schatten</text:p></text:list-item></text:list></draw:text-box></draw:frame><presentation:notes><draw:frame><draw:text-box><text:p>Sprechernotiz: Größe ß</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>
  <draw:page draw:name="Ausblick"><draw:frame><draw:text-box><text:p>Zählung im Frühjahr</text:p></draw:text-box></draw:frame></draw:page>
</office:presentation>`)
