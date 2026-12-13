pub mod docx;
pub mod epub;
pub mod fb2;
pub mod mobi;

use crate::models::{escape_html, filename_stem, Book};

pub fn detect_format(filename: &str, data: &[u8]) -> &'static str {
    let lower = filename.to_lowercase();
    if lower.ends_with(".epub") {
        return "epub";
    }
    if lower.ends_with(".docx") {
        return "docx";
    }
    if lower.ends_with(".fb2") || lower.ends_with(".fb2.zip") {
        return "fb2";
    }
    if lower.ends_with(".mobi") || lower.ends_with(".prc") || lower.ends_with(".azw") {
        return "mobi";
    }
    if lower.ends_with(".pdf") {
        return "pdf";
    }

    if data.starts_with(b"%PDF") {
        return "pdf";
    }
    if data.len() > 68 && &data[60..68] == b"BOOKMOBI" {
        return "mobi";
    }
    let head = String::from_utf8_lossy(&data[..data.len().min(512)]).to_lowercase();
    if head.contains("<fictionbook") {
        return "fb2";
    }
    if data.starts_with(b"PK\x03\x04") {
        let peek = String::from_utf8_lossy(&data[..data.len().min(128)]);
        if peek.contains("mimetypeapplication/epub+zip") {
            return "epub";
        }
    }
    "txt"
}

pub fn parse_book(filename: &str, data: &[u8]) -> Result<Book, String> {
    match detect_format(filename, data) {
        "epub" => epub::parse_epub(data, filename),
        "docx" => docx::parse_docx(data, filename),
        "fb2" => fb2::parse_fb2(data, filename),
        "mobi" => mobi::parse_mobi(data, filename),
        "pdf" => Ok(Book::fallback(
            filename_stem(filename),
            "PDF",
            "<p>PDF-документ открыт в встроенном движке рендеринга страниц и режиме Reflow.</p>"
                .to_string(),
        )),
        _ => {
            let text = String::from_utf8_lossy(data);
            let mut html = String::with_capacity(text.len());
            for para in text.split("\n\n") {
                let t = para.trim();
                if !t.is_empty() {
                    html.push_str("<p>");
                    html.push_str(&escape_html(t).replace('\n', "<br/>"));
                    html.push_str("</p>");
                }
            }
            Ok(Book::fallback(filename_stem(filename), "TXT", html))
        }
    }
}
