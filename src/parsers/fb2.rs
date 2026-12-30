use std::collections::HashMap;
use std::io::{Cursor, Read};

use encoding_rs::Encoding;
use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

use crate::models::{escape_html, filename_stem, is_gibberish_blob, Book, BookMetadata, Chapter};

const MAX_FB2_BYTES: usize = 64 * 1024 * 1024;

pub fn parse_fb2(data: &[u8], filename: &str) -> Result<Book, String> {
    if data.len() >= 4 && &data[0..4] == b"PK\x03\x04" {
        let cursor = Cursor::new(data);
        let mut archive =
            ZipArchive::new(cursor).map_err(|e| format!("Ошибка FB2.ZIP: {}", e))?;
        for i in 0..archive.len() {
            if let Ok(mut f) = archive.by_index(i) {
                if f.name().to_lowercase().ends_with(".fb2") {
                    if f.size() as usize > MAX_FB2_BYTES {
                        return Err("Файл FB2 внутри архива превышает допустимый размер (64 МБ)".to_string());
                    }
                    let mut buf = Vec::with_capacity(f.size().min(32 * 1024 * 1024) as usize);
                    f.take(MAX_FB2_BYTES as u64 + 1)
                        .read_to_end(&mut buf)
                        .map_err(|e| format!("Ошибка чтения FB2 из архива: {}", e))?;
                    if buf.len() > MAX_FB2_BYTES {
                        return Err("Распакованный файл FB2 превышает допустимый размер (64 МБ)".to_string());
                    }
                    return parse_fb2_xml(&buf, filename);
                }
            }
        }
        return Err("Внутри ZIP-архива не найден файл .fb2".to_string());
    }
    parse_fb2_xml(data, filename)
}

fn decode_xml_bytes(data: &[u8]) -> String {
    let header_len = data.len().min(256);
    let header = String::from_utf8_lossy(&data[..header_len]).to_lowercase();
    if let Some(pos) = header.find("encoding=") {
        let rest = &header[pos + 9..];
        let quote = rest.chars().next().unwrap_or('"');
        if quote == '"' || quote == '\'' {
            if let Some(end) = rest[1..].find(quote) {
                let label = rest[1..1 + end].trim();
                if let Some(enc) = Encoding::for_label(label.as_bytes()) {
                    let (cow, _, _) = enc.decode(data);
                    return cow.into_owned();
                }
            }
        }
    }
    String::from_utf8_lossy(data).into_owned()
}

fn parse_fb2_xml(data: &[u8], filename: &str) -> Result<Book, String> {
    let xml = decode_xml_bytes(data);
    let binaries = collect_binaries(&xml);

    let mut reader = Reader::from_str(&xml);
    reader.trim_text(false);
    reader.check_end_names(false);
    let mut buf = Vec::new();

    let mut title = String::new();
    let mut author_first = String::new();
    let mut author_last = String::new();
    let mut language = String::new();
    let mut cover_href: Option<String> = None;

    let mut in_title_info = false;
    let mut in_author = false;
    let mut in_coverpage = false;
    let mut in_body = false;
    let mut skip_depth: usize = 0;
    let mut section_depth: usize = 0;
    let mut in_section_title = false;
    let mut current_meta_tag = String::new();

    let mut chapters: Vec<Chapter> = Vec::new();
    let mut cur_title = String::new();
    let mut cur_html = String::with_capacity(8192);

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "title-info" => in_title_info = true,
                    "author" if in_title_info => in_author = true,
                    "coverpage" if in_title_info => in_coverpage = true,
                    "book-title" | "lang" if in_title_info => current_meta_tag = name,
                    "first-name" | "last-name" if in_author => current_meta_tag = name,
                    "binary" | "stylesheet" | "style" | "script" => {
                        skip_depth += 1;
                    }
                    "body" => {
                        if !in_body && skip_depth == 0 {
                            in_body = true;
                        }
                    }
                    "section" if in_body => {
                        if section_depth == 0 && !cur_html.trim().is_empty() {
                            flush_chapter(&mut chapters, &mut cur_title, &mut cur_html);
                        }
                        section_depth += 1;
                    }
                    "title" if in_body => {
                        in_section_title = true;
                        if section_depth <= 1 {
                            cur_html.push_str("<h2>");
                        } else {
                            cur_html.push_str("<h3>");
                        }
                    }
                    "subtitle" if in_body => cur_html.push_str("<h4>"),
                    "epigraph" if in_body => cur_html.push_str("<blockquote class=\"fb2-epigraph\">"),
                    "cite" if in_body => cur_html.push_str("<blockquote>"),
                    "poem" if in_body => cur_html.push_str("<div class=\"fb2-poem\">"),
                    "stanza" if in_body => cur_html.push_str("<p class=\"fb2-stanza\">"),
                    "v" if in_body => {}
                    "p" if in_body => {
                        if !in_section_title {
                            cur_html.push_str("<p>");
                        }
                    }
                    "emphasis" if in_body => cur_html.push_str("<em>"),
                    "strong" if in_body => cur_html.push_str("<strong>"),
                    "image" => {
                        if let Some(href) = get_image_href(&e) {
                            if in_coverpage && cover_href.is_none() {
                                cover_href = Some(href);
                            } else if in_body && skip_depth == 0 {
                                if let Some(data_url) = binaries.get(&href) {
                                    cur_html.push_str("<img class=\"book-img\" loading=\"lazy\" decoding=\"async\" src=\"");
                                    cur_html.push_str(data_url);
                                    cur_html.push_str("\" alt=\"\"/>");
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "empty-line" && in_body {
                    cur_html.push_str("<br/>");
                } else if name == "image" {
                    if let Some(href) = get_image_href(&e) {
                        if in_coverpage && cover_href.is_none() {
                            cover_href = Some(href);
                        } else if in_body && skip_depth == 0 {
                            if let Some(data_url) = binaries.get(&href) {
                                cur_html.push_str("<img class=\"book-img\" loading=\"lazy\" decoding=\"async\" src=\"");
                                cur_html.push_str(data_url);
                                cur_html.push_str("\" alt=\"\"/>");
                            }
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "title-info" => in_title_info = false,
                    "author" => in_author = false,
                    "coverpage" => in_coverpage = false,
                    "book-title" | "lang" | "first-name" | "last-name" => current_meta_tag.clear(),
                    "binary" | "stylesheet" | "style" | "script" => {
                        skip_depth = skip_depth.saturating_sub(1);
                    }
                    "body" => {
                        if in_body {
                            flush_chapter(&mut chapters, &mut cur_title, &mut cur_html);
                            in_body = false;
                        }
                    }
                    "section" if in_body => {
                        section_depth = section_depth.saturating_sub(1);
                        if section_depth == 0 {
                            flush_chapter(&mut chapters, &mut cur_title, &mut cur_html);
                        }
                    }
                    "title" if in_body => {
                        in_section_title = false;
                        if section_depth <= 1 {
                            cur_html.push_str("</h2>");
                        } else {
                            cur_html.push_str("</h3>");
                        }
                    }
                    "subtitle" if in_body => cur_html.push_str("</h4>"),
                    "epigraph" | "cite" if in_body => cur_html.push_str("</blockquote>"),
                    "poem" if in_body => cur_html.push_str("</div>"),
                    "stanza" if in_body => cur_html.push_str("</p>"),
                    "v" if in_body => cur_html.push_str("<br/>"),
                    "p" if in_body => {
                        if in_section_title {
                            cur_html.push(' ');
                            cur_title.push(' ');
                        } else {
                            cur_html.push_str("</p>");
                        }
                    }
                    "emphasis" if in_body => cur_html.push_str("</em>"),
                    "strong" if in_body => cur_html.push_str("</strong>"),
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if let Ok(t) = e.unescape() {
                    if in_title_info && !current_meta_tag.is_empty() {
                        let s = t.trim();
                        if !s.is_empty() {
                            match current_meta_tag.as_str() {
                                "book-title" if title.is_empty() => title = s.to_string(),
                                "first-name" if author_first.is_empty() => author_first = s.to_string(),
                                "last-name" if author_last.is_empty() => author_last = s.to_string(),
                                "lang" if language.is_empty() => language = s.to_string(),
                                _ => {}
                            }
                        }
                    } else if in_body && skip_depth == 0 && !is_gibberish_blob(&t) {
                        if in_section_title && cur_title.len() < 120 {
                            cur_title.push_str(t.trim());
                        }
                        cur_html.push_str(&escape_html(&t));
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    flush_chapter(&mut chapters, &mut cur_title, &mut cur_html);

    if title.is_empty() {
        title = filename_stem(filename);
    }
    let author = format!("{} {}", author_first, author_last).trim().to_string();
    let cover_data_url = cover_href.and_then(|h| binaries.get(&h).cloned());

    if chapters.is_empty() {
        return Err("В FB2 файле не найден текст книги".to_string());
    }

    Ok(Book {
        metadata: BookMetadata {
            title,
            author,
            language,
            format: "FB2".to_string(),
            cover_data_url,
        },
        chapters,
    })
}

fn flush_chapter(chapters: &mut Vec<Chapter>, cur_title: &mut String, cur_html: &mut String) {
    if !cur_html.trim().is_empty() {
        let idx = chapters.len();
        let ch_title = cur_title.trim().to_string();
        let ch_title = if ch_title.is_empty() {
            format!("Глава {}", idx + 1)
        } else {
            ch_title
        };
        chapters.push(Chapter {
            id: format!("fb2-{}", idx),
            title: ch_title,
            html: std::mem::take(cur_html),
        });
    }
    cur_title.clear();
    cur_html.clear();
}

fn get_image_href(e: &quick_xml::events::BytesStart<'_>) -> Option<String> {
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        if k == "href" {
            if let Ok(v) = attr.unescape_value() {
                return Some(v.trim_start_matches('#').to_string());
            }
        }
    }
    None
}

fn sanitize_fb2_image_mime(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/png" => "image/png",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        "image/avif" => "image/avif",
        _ => "image/jpeg",
    }
}

fn find_binary_tag_start(xml: &str) -> Option<usize> {
    let needle = b"<binary";
    xml.as_bytes()
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle))
}

fn collect_binaries(xml: &str) -> HashMap<String, String> {
    const MAX_FB2_B64_BYTES: usize = 2_200_000;
    let mut map = HashMap::new();
    let slice = match find_binary_tag_start(xml) {
        Some(pos) => &xml[pos..],
        None => return map,
    };

    let mut reader = Reader::from_str(slice);
    reader.trim_text(true);
    reader.check_end_names(false);
    let mut buf = Vec::new();
    let mut cur_id: Option<String> = None;
    let mut cur_mime: &'static str = "image/jpeg";
    let mut cur_data = String::new();
    let mut cur_overflow = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "binary" {
                    cur_id = None;
                    cur_mime = "image/jpeg";
                    cur_data.clear();
                    cur_overflow = false;
                    for attr in e.attributes().flatten() {
                        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
                        let v = attr.unescape_value().map(|s| s.into_owned()).unwrap_or_default();
                        if k == "id" {
                            cur_id = Some(v);
                        } else if k == "content-type" && !v.is_empty() {
                            cur_mime = sanitize_fb2_image_mime(&v);
                        }
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if cur_id.is_some() && !cur_overflow {
                    if let Ok(t) = e.unescape() {
                        for ch in t.chars() {
                            if ch.is_ascii_alphanumeric() || ch == '+' || ch == '/' || ch == '=' {
                                if cur_data.len() >= MAX_FB2_B64_BYTES {
                                    cur_overflow = true;
                                    cur_data.clear();
                                    break;
                                }
                                cur_data.push(ch);
                            }
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "binary" {
                    if let Some(id) = cur_id.take() {
                        if !cur_overflow && !cur_data.is_empty() {
                            map.insert(id, format!("data:{};base64,{}", cur_mime, cur_data));
                        }
                    }
                    cur_data.clear();
                    cur_overflow = false;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_binaries_handles_uppercase_and_sanitizes_mime_and_b64() {
        let xml = r#"<FictionBook><BINARY id="c.jpg" content-type="image/svg+xml&quot; onerror=alert(1)">QUJD</BINARY></FictionBook>"#;
        let bins = collect_binaries(xml);
        assert_eq!(bins.get("c.jpg").map(String::as_str), Some("data:image/jpeg;base64,QUJD"));
    }
}
