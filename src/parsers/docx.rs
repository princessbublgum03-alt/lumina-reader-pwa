use std::io::{Cursor, Read};

use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

use crate::models::{escape_html, filename_stem, Book, BookMetadata, Chapter};

pub fn parse_docx(data: &[u8], filename: &str) -> Result<Book, String> {
    let cursor = Cursor::new(data);
    let mut archive =
        ZipArchive::new(cursor).map_err(|e| format!("Ошибка DOCX архива: {}", e))?;

    let mut title = String::new();
    let mut author = String::new();

    const MAX_DOCX_CORE_BYTES: usize = 1024 * 1024;
    const MAX_DOCX_DOC_BYTES: usize = 24 * 1024 * 1024;

    if let Ok(core) = archive.by_name("docProps/core.xml") {
        let mut core_buf = Vec::new();
        if core.take(MAX_DOCX_CORE_BYTES as u64 + 1).read_to_end(&mut core_buf).is_ok()
            && core_buf.len() <= MAX_DOCX_CORE_BYTES
        {
            let core_xml = String::from_utf8_lossy(&core_buf);
            extract_core_props(&core_xml, &mut title, &mut author);
        }
    }

    let doc_xml = {
        let doc = archive
            .by_name("word/document.xml")
            .map_err(|_| "Не найден word/document.xml внутри DOCX".to_string())?;
        let mut doc_buf = Vec::with_capacity((doc.size() as usize).min(MAX_DOCX_DOC_BYTES));
        doc.take(MAX_DOCX_DOC_BYTES as u64 + 1)
            .read_to_end(&mut doc_buf)
            .map_err(|e| format!("Ошибка чтения word/document.xml: {}", e))?;
        if doc_buf.len() > MAX_DOCX_DOC_BYTES {
            return Err("DOCX документ слишком большой (> 24 МБ XML)".to_string());
        }
        String::from_utf8(doc_buf)
            .unwrap_or_else(|e| String::from_utf8_lossy(&e.into_bytes()).into_owned())
    };

    let chapters = parse_document_xml(&doc_xml);
    if chapters.is_empty() {
        return Err("В DOCX документе не найден текст".to_string());
    }

    if title.is_empty() {
        title = filename_stem(filename);
    }

    Ok(Book {
        metadata: BookMetadata {
            title,
            author,
            language: String::new(),
            format: "DOCX".to_string(),
            cover_data_url: None,
        },
        chapters,
    })
}

fn extract_core_props(xml: &str, title: &mut String, author: &mut String) {
    let mut reader = Reader::from_str(xml);
    reader.trim_text(true);
    let mut buf = Vec::new();
    let mut tag = String::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                tag = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
            }
            Ok(Event::Text(e)) => {
                if let Ok(t) = e.unescape() {
                    let s = t.trim();
                    if !s.is_empty() {
                        if tag == "title" && title.is_empty() {
                            *title = s.to_string();
                        } else if tag == "creator" && author.is_empty() {
                            *author = s.to_string();
                        }
                    }
                }
            }
            Ok(Event::End(_)) => tag.clear(),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
}

fn parse_document_xml(xml: &str) -> Vec<Chapter> {
    let mut reader = Reader::from_str(xml);
    reader.trim_text(false);
    let mut buf = Vec::new();

    let mut chapters: Vec<Chapter> = Vec::new();
    let mut cur_ch_title = String::from("Документ");
    let mut cur_ch_html = String::with_capacity(8192);

    let mut in_p = false;
    let mut in_r = false;
    let mut in_t = false;
    let mut p_heading_level: u8 = 0;
    let mut r_bold = false;
    let mut r_italic = false;
    let mut p_plain = String::new();
    let mut p_html = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "p" => {
                        in_p = true;
                        p_heading_level = 0;
                        p_plain.clear();
                        p_html.clear();
                    }
                    "r" if in_p => {
                        in_r = true;
                        r_bold = false;
                        r_italic = false;
                    }
                    "t" if in_r => in_t = true,
                    "pstyle" if in_p => p_heading_level = detect_heading_style(&e),
                    "b" if in_r => r_bold = true,
                    "i" if in_r => r_italic = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "pstyle" if in_p => p_heading_level = detect_heading_style(&e),
                    "b" if in_r => r_bold = true,
                    "i" if in_r => r_italic = true,
                    "br" if in_r => p_html.push_str("<br/>"),
                    "tab" if in_r => p_html.push_str(" &emsp; "),
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if in_t {
                    if let Ok(t) = e.unescape() {
                        p_plain.push_str(&t);
                        let escaped = escape_html(&t);
                        if r_bold && r_italic {
                            p_html.push_str("<strong><em>");
                            p_html.push_str(&escaped);
                            p_html.push_str("</em></strong>");
                        } else if r_bold {
                            p_html.push_str("<strong>");
                            p_html.push_str(&escaped);
                            p_html.push_str("</strong>");
                        } else if r_italic {
                            p_html.push_str("<em>");
                            p_html.push_str(&escaped);
                            p_html.push_str("</em>");
                        } else {
                            p_html.push_str(&escaped);
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "t" => in_t = false,
                    "r" => in_r = false,
                    "p" if in_p => {
                        in_p = false;
                        let trimmed = p_plain.trim();
                        if !trimmed.is_empty() {
                            if p_heading_level == 1 && !cur_ch_html.trim().is_empty() {
                                let idx = chapters.len();
                                chapters.push(Chapter {
                                    id: format!("docx-{}", idx),
                                    title: cur_ch_title.clone(),
                                    html: std::mem::take(&mut cur_ch_html),
                                });
                                cur_ch_title = trimmed.chars().take(80).collect();
                            } else if p_heading_level == 1 && chapters.is_empty() && cur_ch_html.is_empty() {
                                cur_ch_title = trimmed.chars().take(80).collect();
                            }

                            match p_heading_level {
                                1 => {
                                    cur_ch_html.push_str("<h2>");
                                    cur_ch_html.push_str(&p_html);
                                    cur_ch_html.push_str("</h2>");
                                }
                                2 => {
                                    cur_ch_html.push_str("<h3>");
                                    cur_ch_html.push_str(&p_html);
                                    cur_ch_html.push_str("</h3>");
                                }
                                3 => {
                                    cur_ch_html.push_str("<h4>");
                                    cur_ch_html.push_str(&p_html);
                                    cur_ch_html.push_str("</h4>");
                                }
                                _ => {
                                    cur_ch_html.push_str("<p>");
                                    cur_ch_html.push_str(&p_html);
                                    cur_ch_html.push_str("</p>");
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    if !cur_ch_html.trim().is_empty() {
        let idx = chapters.len();
        chapters.push(Chapter {
            id: format!("docx-{}", idx),
            title: cur_ch_title,
            html: cur_ch_html,
        });
    }

    chapters
}

fn detect_heading_style(e: &quick_xml::events::BytesStart<'_>) -> u8 {
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        if k == "val" {
            if let Ok(v) = attr.unescape_value() {
                let s = v.to_lowercase();
                if s.contains("heading1") || s == "title" || s.contains("заголовок1") {
                    return 1;
                } else if s.contains("heading2") || s == "subtitle" || s.contains("заголовок2") {
                    return 2;
                } else if s.contains("heading3") || s.contains("заголовок3") {
                    return 3;
                }
            }
        }
    }
    0
}
