use encoding_rs::{UTF_8, WINDOWS_1251, WINDOWS_1252};

use crate::models::{
    escape_html, filename_stem, find_ascii_ignore_case, is_gibberish_blob, Book, BookMetadata,
    Chapter,
};

pub fn parse_mobi(data: &[u8], filename: &str) -> Result<Book, String> {
    if data.len() < 86 {
        return Err("Файл слишком мал для формата MOBI".to_string());
    }

    let num_records = read_u16_be(data, 76) as usize;
    if num_records < 2 || data.len() < 78 + num_records * 8 {
        return Err("Поврежден заголовок PalmDB в MOBI".to_string());
    }

    let mut offsets = Vec::with_capacity(num_records);
    for i in 0..num_records {
        let pos = 78 + i * 8;
        offsets.push(read_u32_be(data, pos) as usize);
    }

    let rec0_start = offsets[0];
    let rec0_end = offsets[1].min(data.len());
    if rec0_start >= rec0_end || rec0_end - rec0_start < 16 {
        return Err("Повреждена запись PalmDOC #0".to_string());
    }
    let rec0 = &data[rec0_start..rec0_end];

    let compression = read_u16_be(rec0, 0);
    let text_record_count = read_u16_be(rec0, 8) as usize;
    let encryption_type = read_u16_be(rec0, 12);

    if encryption_type != 0 {
        return Err("Этот MOBI файл защищен DRM-шифрованием и не может быть открыт".to_string());
    }

    let mut encoding_id: u32 = 65001;
    let mut title = String::new();
    let mut extra_data_flags: u32 = 0;

    if rec0.len() >= 132 && &rec0[16..20] == b"MOBI" {
        let mobi_header_len = read_u32_be(rec0, 20) as usize;
        encoding_id = read_u32_be(rec0, 28);
        let full_name_offset = read_u32_be(rec0, 84) as usize;
        let full_name_len = read_u32_be(rec0, 88) as usize;
        if let Some(full_name_end) = full_name_offset.checked_add(full_name_len) {
            if full_name_end <= rec0.len() && full_name_len > 0 {
                title = String::from_utf8_lossy(&rec0[full_name_offset..full_name_end])
                    .trim_matches(char::from(0))
                    .trim()
                    .to_string();
            }
        }
        if mobi_header_len >= 228 && rec0.len() >= 244 {
            extra_data_flags = read_u32_be(rec0, 240);
        }
    }

    if title.is_empty() {
        let db_name = String::from_utf8_lossy(&data[0..32])
            .trim_matches(char::from(0))
            .replace('_', " ")
            .trim()
            .to_string();
        title = if db_name.is_empty() {
            filename_stem(filename)
        } else {
            db_name
        };
    }

    let max_rec = (1 + text_record_count).min(num_records);
    let actual_records = max_rec.saturating_sub(1);
    let mut raw_text = Vec::with_capacity(actual_records.saturating_mul(4096).min(16 * 1024 * 1024));

    for i in 1..max_rec {
        let start = offsets[i];
        let end = if i + 1 < num_records {
            offsets[i + 1].min(data.len())
        } else {
            data.len()
        };
        if start >= end {
            continue;
        }
        let mut slice = &data[start..end];
        slice = strip_trailing_entries(slice, extra_data_flags);

        match compression {
            1 => raw_text.extend_from_slice(slice),
            2 => decompress_palmdoc(slice, &mut raw_text),
            17480 => {
                return Err(
                    "Сжатие HUFF/CDIC в этом MOBI пока не поддерживается — конвертируйте в EPUB/FB2"
                        .to_string(),
                );
            }
            _ => raw_text.extend_from_slice(slice),
        }
    }

    let decoded = match encoding_id {
        1251 => WINDOWS_1251.decode(&raw_text).0.into_owned(),
        1252 => WINDOWS_1252.decode(&raw_text).0.into_owned(),
        _ => UTF_8.decode(&raw_text).0.into_owned(),
    };

    let chapters = split_mobi_html_into_chapters(&decoded);
    if chapters.is_empty() {
        return Err("В MOBI файле не найден читаемый текст".to_string());
    }

    Ok(Book {
        metadata: BookMetadata {
            title,
            author: String::new(),
            language: String::new(),
            format: "MOBI".to_string(),
            cover_data_url: None,
        },
        chapters,
    })
}

#[inline]
fn read_u16_be(buf: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([buf[off], buf[off + 1]])
}

#[inline]
fn read_u32_be(buf: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn strip_trailing_entries<'a>(mut data: &'a [u8], flags: u32) -> &'a [u8] {
    let mut mask = flags >> 1;
    while mask > 0 {
        if (mask & 1) != 0 {
            if let Some(size) = read_trailing_vwi(data) {
                if size <= data.len() {
                    data = &data[..data.len() - size];
                }
            }
        }
        mask >>= 1;
    }
    if (flags & 1) != 0 && !data.is_empty() {
        let overlap = ((data[data.len() - 1] & 0x03) as usize) + 1;
        if overlap <= data.len() {
            data = &data[..data.len() - overlap];
        }
    }
    data
}

fn read_trailing_vwi(data: &[u8]) -> Option<usize> {
    let mut val: usize = 0;
    let mut shift = 0;
    for &b in data.iter().rev().take(4) {
        val |= ((b & 0x7F) as usize) << shift;
        shift += 7;
        if (b & 0x80) != 0 {
            return Some(val);
        }
    }
    None
}

fn decompress_palmdoc(input: &[u8], out: &mut Vec<u8>) {
    let mut i = 0;
    while i < input.len() {
        let b = input[i];
        i += 1;
        match b {
            0x00 | 0x09..=0x7F => out.push(b),
            0x01..=0x08 => {
                let count = b as usize;
                let end = (i + count).min(input.len());
                out.extend_from_slice(&input[i..end]);
                i = end;
            }
            0x80..=0xBF => {
                if i >= input.len() {
                    break;
                }
                let next = input[i];
                i += 1;
                let pair = (((b as u16) << 8) | (next as u16)) & 0x3FFF;
                let dist = (pair >> 3) as usize;
                let len = ((pair & 0x07) as usize) + 3;
                if dist > 0 && dist <= out.len() {
                    for _ in 0..len {
                        let idx = out.len() - dist;
                        let byte = out[idx];
                        out.push(byte);
                    }
                }
            }
            0xC0..=0xFF => {
                out.push(b' ');
                out.push(b ^ 0x80);
            }
        }
    }
}

fn split_mobi_html_into_chapters(raw: &str) -> Vec<Chapter> {
    let cleaned = sanitize_mobi_markup(raw);
    let parts: Vec<&str> = cleaned.split("<!--PAGEBREAK-->").collect();
    let mut chapters = Vec::new();
    let mut buffer = String::new();

    for part in parts {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        buffer.push_str(trimmed);
        if buffer.len() >= 1800 {
            let idx = chapters.len();
            chapters.push(Chapter {
                id: format!("mobi-{}", idx),
                title: format!("Раздел {}", idx + 1),
                html: std::mem::take(&mut buffer),
            });
        }
    }

    if !buffer.trim().is_empty() {
        let idx = chapters.len();
        chapters.push(Chapter {
            id: format!("mobi-{}", idx),
            title: format!("Раздел {}", idx + 1),
            html: buffer,
        });
    }

    if chapters.is_empty() && !raw.trim().is_empty() {
        chapters.push(Chapter {
            id: "mobi-0".to_string(),
            title: "Текст".to_string(),
            html: format!("<p>{}</p>", escape_html(raw.trim())),
        });
    }

    chapters
}

fn sanitize_mobi_markup(input: &str) -> String {
    // Zero-allocation ASCII case-insensitive body search (also avoids Unicode byte-offset mismatch)
    let body_slice = if let Some(start) = find_ascii_ignore_case(input, "<body") {
        if let Some(gt) = input[start..].find('>') {
            let after = start + gt + 1;
            let end = find_ascii_ignore_case(&input[after..], "</body>")
                .map(|e| after + e)
                .unwrap_or(input.len());
            &input[after..end]
        } else {
            input
        }
    } else {
        input
    };

    let mut out = String::with_capacity(body_slice.len());
    let mut in_tag = false;
    let mut skip_depth: usize = 0;
    let mut tag_buf = String::new();
    let mut text_buf = String::new();

    for ch in body_slice.chars() {
        if in_tag {
            tag_buf.push(ch);
            if ch == '>' {
                in_tag = false;
                let tl = tag_buf.to_lowercase();
                let is_close = tl.starts_with("</");
                let is_self = tl.ends_with("/>");
                let tag_name = tl
                    .trim_start_matches('<')
                    .trim_start_matches('/')
                    .split(|c: char| c.is_whitespace() || c == '>' || c == '/')
                    .next()
                    .unwrap_or("");

                if matches!(
                    tag_name,
                    "head" | "style" | "script" | "title" | "metadata" | "defs" | "xml"
                ) {
                    if is_close {
                        skip_depth = skip_depth.saturating_sub(1);
                    } else if !is_self {
                        skip_depth += 1;
                    }
                } else if skip_depth == 0 {
                    if tl.contains("pagebreak") {
                        out.push_str("<!--PAGEBREAK-->");
                    } else if is_safe_mobi_tag(&tl) {
                        out.push_str(&strip_attributes(&tag_buf));
                    }
                }
                tag_buf.clear();
            }
        } else if ch == '<' {
            if !text_buf.is_empty() {
                if skip_depth == 0 && !is_gibberish_blob(&text_buf) {
                    out.push_str(&text_buf);
                }
                text_buf.clear();
            }
            in_tag = true;
            tag_buf.clear();
            tag_buf.push(ch);
        } else if ch != '\0' && skip_depth == 0 {
            text_buf.push(ch);
        }
    }

    if !text_buf.is_empty() && skip_depth == 0 && !is_gibberish_blob(&text_buf) {
        out.push_str(&text_buf);
    }

    out
}

fn is_safe_mobi_tag(tag_lower: &str) -> bool {
    let trimmed = tag_lower.trim_start_matches('<').trim_start_matches('/');
    let name = trimmed
        .split(|c: char| c.is_whitespace() || c == '>' || c == '/')
        .next()
        .unwrap_or("");
    matches!(
        name,
        "p" | "div"
            | "br"
            | "hr"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "blockquote"
            | "b"
            | "strong"
            | "i"
            | "em"
            | "u"
            | "ul"
            | "ol"
            | "li"
            | "span"
    )
}

fn strip_attributes(tag: &str) -> String {
    let is_closing = tag.starts_with("</");
    let is_self_closing = tag.ends_with("/>");
    let inner = tag.trim_start_matches('<').trim_start_matches('/');
    let name = inner
        .split(|c: char| c.is_whitespace() || c == '>' || c == '/')
        .next()
        .unwrap_or("")
        .to_lowercase();
    if is_closing {
        format!("</{}>", name)
    } else if is_self_closing || name == "br" || name == "hr" {
        format!("<{}/>", name)
    } else {
        format!("<{}>", name)
    }
}
