//! OpenDocument text, spreadsheets and presentations (odt, ods, odp) to Markdown: the package is a zip archive whose
//! `content.xml` holds the document; list styles may also live in `styles.xml`. Headings, paragraphs, bulleted and
//! numbered lists, links, footnotes, tables (one per sheet in a spreadsheet, under the sheet's name) and slides
//! (under "Slide n", speaker notes after them) are kept; formatting, images and drawings are not.
//!
//! Bounds: a part's declared and actual decompressed size, its inflate ratio, the package's entry count, repeated
//! rows and columns (a spreadsheet may repeat one empty cell a million times), table size and the output length.

use std::collections::HashMap;
use std::io::{Cursor, Read as _};

use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};

use crate::office::{Format, MAX_FILE_BYTES, MAX_PACKAGE_ENTRIES, MAX_PART_BYTES, Read, clip};

/// A part larger than this must not inflate more than `MAX_INFLATE_RATIO` times its stored size.
const RATIO_FLOOR_BYTES: u64 = 1024 * 1024;
const MAX_INFLATE_RATIO: u64 = 200;
/// Columns and rows of one table that are kept; the rest is cut and reported.
const MAX_COLUMNS: usize = 64;
const MAX_ROWS: usize = 5000;
/// Spaces one `text:s` may stand for.
const MAX_SPACES: usize = 64;
const MAX_LIST_DEPTH: usize = 10;

fn read_part(archive: &mut zip::ZipArchive<Cursor<&[u8]>>, name: &str) -> Result<Option<Vec<u8>>, String> {
    let mut entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(format!("{name}: {error}")),
    };
    let declared = entry.size();
    if declared > MAX_PART_BYTES {
        return Err(format!("{name} unpacks to more than {} MiB", MAX_PART_BYTES / 1024 / 1024));
    }
    if declared > RATIO_FLOOR_BYTES && declared / entry.compressed_size().max(1) > MAX_INFLATE_RATIO {
        return Err(format!("{name} is compressed more than {MAX_INFLATE_RATIO} times (a zip bomb)"));
    }
    // The declared size may lie: never inflate more than the limit, whatever the header says.
    let mut bytes = Vec::with_capacity(declared.min(MAX_PART_BYTES) as usize);
    (&mut entry).take(MAX_PART_BYTES + 1).read_to_end(&mut bytes).map_err(|error| format!("{name}: {error}"))?;
    if bytes.len() as u64 > MAX_PART_BYTES {
        return Err(format!("{name} unpacks to more than {} MiB", MAX_PART_BYTES / 1024 / 1024));
    }
    Ok(Some(bytes))
}

fn attribute(element: &BytesStart<'_>, name: &str) -> Option<String> {
    let value = element.try_get_attribute(name).ok().flatten()?;
    let text: &str = &value.value;
    Some(quick_xml::escape::unescape(text).map_or_else(|_| text.to_string(), |value| value.into_owned()))
}

fn number(element: &BytesStart<'_>, name: &str) -> usize {
    attribute(element, name).and_then(|value| value.trim().parse().ok()).unwrap_or(1).max(1)
}

/// Which levels of each list style are numbered (`text:list-level-style-number`) rather than bulleted.
fn list_styles(xml: &[u8], styles: &mut HashMap<String, [bool; MAX_LIST_DEPTH]>) {
    let mut reader = Reader::from_reader(xml);
    let mut buffer = Vec::new();
    let mut current: Option<String> = None;
    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element)) if element.name().as_ref() == "text:list-style" => current = attribute(&element, "style:name"),
            Ok(Event::End(element)) if element.name().as_ref() == "text:list-style" => current = None,
            Ok(Event::Start(element) | Event::Empty(element)) if element.name().as_ref() == "text:list-level-style-number" => {
                if let Some(name) = &current {
                    let level = number(&element, "text:level").min(MAX_LIST_DEPTH) - 1;
                    styles.entry(name.clone()).or_insert([false; MAX_LIST_DEPTH])[level] = true;
                }
            }
            Ok(Event::Start(element) | Event::Empty(element)) if element.name().as_ref() == "text:list-level-style-bullet" => {
                if let Some(name) = &current {
                    styles.entry(name.clone()).or_insert([false; MAX_LIST_DEPTH]);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buffer.clear();
    }
}

enum Container {
    Cell,
    Note,
    Notes,
}

struct Paragraph {
    text: String,
    heading: usize,
    /// The previous character was white space (ODF collapses runs of white space into one space).
    space: bool,
    links: Vec<(String, usize)>,
}

struct List {
    style: Option<String>,
    counter: usize,
    started: bool,
}

#[derive(Default)]
struct Table {
    name: String,
    rows: Vec<Vec<String>>,
    row: Vec<String>,
    row_repeat: usize,
    cell: String,
    cell_repeat: usize,
}

struct Walker<'a> {
    format: Format,
    styles: &'a HashMap<String, [bool; MAX_LIST_DEPTH]>,
    out: String,
    chars: usize,
    limit: usize,
    truncated: bool,
    /// Rows or columns beyond the table bounds were left out.
    cut: bool,
    warnings: Vec<String>,
    paragraphs: Vec<Paragraph>,
    lists: Vec<List>,
    tables: Vec<Table>,
    containers: Vec<Container>,
    notes: Vec<String>,
    notes_heading: bool,
    /// The last block written was a list line (the next list line follows it on the next line).
    in_list: bool,
    slide: usize,
    skip: usize,
}

fn escape_cell(text: &str) -> String {
    text.trim().replace('|', "\\|").replace('\n', "<br>")
}

impl Walker<'_> {
    fn block(&mut self, text: &str, tight: bool) {
        if self.truncated || text.is_empty() {
            return;
        }
        let separator = if self.out.is_empty() { "" } else if tight && self.in_list { "\n" } else { "\n\n" };
        self.in_list = tight;
        let size = separator.chars().count() + text.chars().count();
        if self.chars + size > self.limit {
            let mut rest = format!("{separator}{text}");
            clip(&mut rest, self.limit.saturating_sub(self.chars));
            self.out.push_str(&rest);
            self.chars = self.limit;
            self.truncated = true;
            return;
        }
        self.out.push_str(separator);
        self.out.push_str(text);
        self.chars += size;
    }

    fn push_text(&mut self, text: &str) {
        let Some(paragraph) = self.paragraphs.last_mut() else { return };
        for character in text.chars() {
            if character.is_whitespace() {
                if !paragraph.space {
                    paragraph.text.push(' ');
                    paragraph.space = true;
                }
            } else {
                paragraph.text.push(character);
                paragraph.space = false;
            }
        }
    }

    fn push_raw(&mut self, text: &str) {
        if let Some(paragraph) = self.paragraphs.last_mut() {
            paragraph.text.push_str(text);
            paragraph.space = text.ends_with(' ');
        }
    }

    fn ordered(&self, depth: usize) -> bool {
        // A nested list without a style of its own takes the style of the list around it.
        let style = self.lists[..depth].iter().rev().find_map(|list| list.style.as_ref());
        style.and_then(|name| self.styles.get(name)).is_some_and(|levels| levels[(depth - 1).min(MAX_LIST_DEPTH - 1)])
    }

    fn end_paragraph(&mut self) {
        let Some(paragraph) = self.paragraphs.pop() else { return };
        let text = paragraph.text.trim().to_string();
        match self.containers.last() {
            Some(Container::Note) => {
                if let Some(note) = self.notes.last_mut() {
                    if !note.is_empty() && !text.is_empty() {
                        note.push(' ');
                    }
                    note.push_str(&text.replace('\n', " "));
                }
            }
            Some(Container::Cell) => {
                if let Some(table) = self.tables.last_mut() {
                    if !table.cell.is_empty() && !text.is_empty() {
                        table.cell.push('\n');
                    }
                    table.cell.push_str(&text);
                }
            }
            container => {
                if text.is_empty() {
                    return;
                }
                if matches!(container, Some(Container::Notes)) && !self.notes_heading {
                    self.notes_heading = true;
                    self.block("**Notes**", false);
                }
                if paragraph.heading > 0 {
                    let line = format!("{} {}", "#".repeat(paragraph.heading.min(6)), text.replace('\n', " "));
                    self.block(&line, false);
                } else if !self.lists.is_empty() {
                    let depth = self.lists.len();
                    let indent = "  ".repeat(depth - 1);
                    let ordered = self.ordered(depth);
                    let list = self.lists.last_mut().expect("depth is not zero");
                    let line = if list.started {
                        format!("{indent}  {}", text.replace('\n', " "))
                    } else {
                        list.started = true;
                        let marker = if ordered { format!("{}.", list.counter) } else { "-".to_string() };
                        format!("{indent}{marker} {}", text.replace('\n', " "))
                    };
                    self.block(&line, true);
                } else {
                    self.block(&text.replace('\n', "  \n"), false);
                }
            }
        }
    }

    fn end_cell(&mut self) {
        let Some(table) = self.tables.last_mut() else { return };
        let cell = std::mem::take(&mut table.cell);
        let room = MAX_COLUMNS.saturating_sub(table.row.len());
        if table.cell_repeat > room && !cell.trim().is_empty() {
            self.cut = true;
        }
        for _ in 0..table.cell_repeat.min(room) {
            table.row.push(cell.clone());
        }
    }

    fn end_row(&mut self) {
        let Some(table) = self.tables.last_mut() else { return };
        let mut row = std::mem::take(&mut table.row);
        while row.last().is_some_and(|cell| cell.trim().is_empty()) {
            row.pop();
        }
        // Repeated empty rows (a sheet padded to a million rows) stand for one row; trailing ones go at the end.
        let repeat = if row.is_empty() { 1 } else { table.row_repeat };
        let room = MAX_ROWS.saturating_sub(table.rows.len());
        if repeat > room {
            self.cut = true;
        }
        for _ in 0..repeat.min(room) {
            table.rows.push(row.clone());
        }
    }

    fn end_table(&mut self) {
        let Some(mut table) = self.tables.pop() else { return };
        while table.rows.last().is_some_and(Vec::is_empty) {
            table.rows.pop();
        }
        let width = table.rows.iter().map(Vec::len).max().unwrap_or(0);
        let mut text = String::new();
        if width > 0 {
            for (index, row) in table.rows.iter().enumerate() {
                let cells: Vec<String> = (0..width).map(|column| row.get(column).map_or_else(String::new, |cell| escape_cell(cell))).collect();
                text.push_str(&format!("| {} |\n", cells.join(" | ")));
                if index == 0 {
                    text.push_str(&format!("|{}|\n", vec![" --- "; width].join("|")));
                }
            }
        }
        let text = text.trim_end().to_string();
        // A table inside a table cell is kept as that cell's text.
        if let Some(parent) = self.tables.last_mut() {
            let flat: Vec<String> = table.rows.iter().map(|row| row.iter().map(|cell| cell.trim()).filter(|cell| !cell.is_empty()).collect::<Vec<_>>().join(", ")).collect();
            if !parent.cell.is_empty() {
                parent.cell.push('\n');
            }
            parent.cell.push_str(&flat.join("; "));
            return;
        }
        if self.format == Format::Ods {
            let name = if table.name.is_empty() { "Sheet".to_string() } else { table.name.clone() };
            self.block(&format!("## {name}"), false);
            if text.is_empty() {
                self.block("(empty sheet)", false);
                return;
            }
        }
        self.block(&text, false);
    }

    fn start(&mut self, element: &BytesStart<'_>, empty: bool) {
        let name = element.name();
        let name = name.as_ref();
        if self.skip > 0 {
            if !empty {
                self.skip += 1;
            }
            return;
        }
        match name {
            "office:automatic-styles" | "office:font-face-decls" | "office:scripts" | "office:forms" | "office:annotation"
            | "text:note-citation" | "text:tracked-changes" | "text:sequence-decls" | "draw:image" | "svg:title" | "svg:desc"
            | "presentation:sound" | "table:table-header-columns" | "table:table-columns" | "table:table-column" => {
                if !empty {
                    self.skip = 1;
                }
            }
            "text:p" | "text:h" => {
                let heading = if name == "text:h" { number(element, "text:outline-level") } else { 0 };
                self.paragraphs.push(Paragraph { text: String::new(), heading, space: true, links: Vec::new() });
                if empty {
                    self.end_paragraph();
                }
            }
            "text:s" => {
                let count = number(element, "text:c").min(MAX_SPACES);
                self.push_raw(&" ".repeat(count));
            }
            "text:tab" => self.push_raw(" "),
            "text:line-break" => self.push_raw("\n"),
            "text:a" if !empty => {
                let href = attribute(element, "xlink:href").unwrap_or_default();
                if let Some(paragraph) = self.paragraphs.last_mut() {
                    let at = paragraph.text.len();
                    paragraph.links.push((href, at));
                }
            }
            "text:list" if !empty => {
                if self.lists.len() >= MAX_LIST_DEPTH {
                    self.skip = 1;
                    return;
                }
                self.lists.push(List { style: attribute(element, "text:style-name"), counter: 0, started: false });
            }
            "text:list-item" | "text:list-header" if !empty => {
                let header = name == "text:list-header";
                if let Some(list) = self.lists.last_mut() {
                    if !header {
                        list.counter += 1;
                    }
                    list.started = header;
                }
            }
            "text:note" if !empty => {
                self.notes.push(String::new());
                let mark = format!("[^{}]", self.notes.len());
                match (self.paragraphs.is_empty(), self.tables.last_mut()) {
                    (true, Some(table)) => table.cell.push_str(&mark),
                    _ => self.push_raw(&mark),
                }
            }
            "text:note-body" if !empty => self.containers.push(Container::Note),
            "presentation:notes" if !empty => {
                self.notes_heading = false;
                self.containers.push(Container::Notes);
            }
            "draw:page" if !empty => {
                self.slide += 1;
                let title = attribute(element, "draw:name").filter(|value| !value.starts_with("page") && !value.trim().is_empty());
                let heading = match title {
                    Some(title) => format!("## Slide {}: {}", self.slide, title.trim()),
                    None => format!("## Slide {}", self.slide),
                };
                self.block(&heading, false);
            }
            "table:table" => {
                let name = attribute(element, "table:name").unwrap_or_default();
                self.tables.push(Table { name, ..Table::default() });
                if empty {
                    self.end_table();
                }
            }
            "table:table-row" => {
                if let Some(table) = self.tables.last_mut() {
                    table.row_repeat = number(element, "table:number-rows-repeated");
                }
                if empty {
                    self.end_row();
                }
            }
            "table:table-cell" | "table:covered-table-cell" => {
                if let Some(table) = self.tables.last_mut() {
                    table.cell_repeat = number(element, "table:number-columns-repeated");
                    table.cell.clear();
                }
                if empty {
                    self.end_cell();
                } else {
                    self.containers.push(Container::Cell);
                }
            }
            _ => {}
        }
    }

    fn end(&mut self, name: &str) {
        if self.skip > 0 {
            self.skip -= 1;
            return;
        }
        match name {
            "text:p" | "text:h" => self.end_paragraph(),
            "text:a" => {
                let Some(paragraph) = self.paragraphs.last_mut() else { return };
                let Some((href, at)) = paragraph.links.pop() else { return };
                let label = paragraph.text[at..].trim().to_string();
                if !href.is_empty() && !label.is_empty() && !href.starts_with('#') {
                    paragraph.text.truncate(at);
                    paragraph.text.push_str(&format!("[{}]({})", label.replace(']', "\\]"), href.replace(' ', "%20").replace(')', "%29")));
                    paragraph.space = false;
                }
            }
            "text:list" => {
                self.lists.pop();
                // A list that ends stands apart from what follows, even another list.
                if self.lists.is_empty() {
                    self.in_list = false;
                }
            }
            "text:note-body" | "presentation:notes" => {
                self.containers.pop();
            }
            "table:table" => self.end_table(),
            "table:table-row" => self.end_row(),
            "table:table-cell" | "table:covered-table-cell" => {
                self.containers.pop();
                self.end_cell();
            }
            _ => {}
        }
    }

    fn walk(&mut self, xml: &[u8]) -> Result<(), String> {
        let mut reader = Reader::from_reader(xml);
        let mut buffer = Vec::new();
        let mut body = false;
        loop {
            if self.truncated {
                return Ok(());
            }
            let event = reader.read_event_into(&mut buffer).map_err(|error| format!("content.xml is not well-formed: {error}"))?;
            match event {
                Event::Start(element) => {
                    if element.name().as_ref() == "office:body" {
                        body = true;
                    } else if body {
                        self.start(&element, false);
                    }
                }
                Event::Empty(element) if body => self.start(&element, true),
                Event::End(element) => {
                    if element.name().as_ref() == "office:body" {
                        body = false;
                    } else if body {
                        self.end(element.name().as_ref());
                    }
                }
                Event::Text(text) if body && self.skip == 0 => {
                    let raw: &str = &text;
                    let value = quick_xml::escape::unescape(raw).map_err(|error| error.to_string())?;
                    self.push_text(&value);
                }
                Event::CData(text) if body && self.skip == 0 => {
                    let raw: &str = &text;
                    let value = raw.to_string();
                    self.push_text(&value);
                }
                Event::GeneralRef(reference) if body && self.skip == 0 => {
                    let value = match reference.resolve_char_ref() {
                        Ok(Some(character)) => character.to_string(),
                        _ => match reference.as_ref() {
                            "lt" => "<".into(),
                            "gt" => ">".into(),
                            "amp" => "&".into(),
                            "apos" => "'".into(),
                            "quot" => "\"".into(),
                            other => format!("&{other};"),
                        },
                    };
                    self.push_raw(&value);
                }
                Event::Eof => return Ok(()),
                _ => {}
            }
            buffer.clear();
        }
    }
}

pub fn markdown(file: &[u8], format: Format, limit: usize) -> Result<Read, String> {
    if file.len() > MAX_FILE_BYTES {
        return Err(format!("the file is larger than {} MiB", MAX_FILE_BYTES / 1024 / 1024));
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(file)).map_err(|error| format!("not an OpenDocument package: {error}"))?;
    if archive.len() > MAX_PACKAGE_ENTRIES {
        return Err(format!("the package holds more than {MAX_PACKAGE_ENTRIES} entries"));
    }
    if let Some(mime) = read_part(&mut archive, "mimetype")? {
        let expected: &[u8] = match format {
            Format::Odt => b"application/vnd.oasis.opendocument.text",
            Format::Ods => b"application/vnd.oasis.opendocument.spreadsheet",
            _ => b"application/vnd.oasis.opendocument.presentation",
        };
        if !mime.trim_ascii().starts_with(expected) {
            return Err(format!("the package says it is {}", String::from_utf8_lossy(mime.trim_ascii())));
        }
    }
    let content = read_part(&mut archive, "content.xml")?.ok_or("the package has no content.xml")?;
    let mut styles = HashMap::new();
    if let Some(shared) = read_part(&mut archive, "styles.xml")? {
        list_styles(&shared, &mut styles);
    }
    list_styles(&content, &mut styles);
    let mut walker = Walker {
        format,
        styles: &styles,
        out: String::new(),
        chars: 0,
        limit,
        truncated: false,
        cut: false,
        warnings: Vec::new(),
        paragraphs: Vec::new(),
        lists: Vec::new(),
        tables: Vec::new(),
        containers: Vec::new(),
        notes: Vec::new(),
        notes_heading: false,
        in_list: false,
        slide: 0,
        skip: 0,
    };
    walker.walk(&content)?;
    let notes = std::mem::take(&mut walker.notes);
    for (index, note) in notes.iter().enumerate() {
        walker.block(&format!("[^{}]: {}", index + 1, note.trim()), index > 0);
    }
    if walker.cut {
        walker.warnings.push(format!("A table is larger than {MAX_ROWS} rows or {MAX_COLUMNS} columns; the rest of it was left out."));
    }
    if walker.truncated {
        walker.warnings.push("The document is longer than the reading limit; the rest was left out.".into());
    }
    Ok(Read { markdown: walker.out, truncated: walker.truncated || walker.cut, warnings: walker.warnings })
}
