mod models;
mod notes;
mod parsers;
mod search;
mod typography;

use wasm_bindgen::prelude::*;

fn push_str_bin(buf: &mut Vec<u8>, s: &str) {
    let b = s.as_bytes();
    buf.extend_from_slice(&(b.len() as u32).to_le_bytes());
    buf.extend_from_slice(b);
}

/// Ultra-fast zero-JSON binary serializer for Book:
/// Layout: title, author, language, format, cover_data_url (empty if None),
///         u32 chapter_count, then for each chapter: id, title, html.
#[wasm_bindgen]
pub fn parse_book_binary(filename: &str, data: &[u8]) -> Result<Vec<u8>, JsValue> {
    let book = parsers::parse_book(filename, data)
        .map_err(|e| JsValue::from_str(&e))?;

    let approx_size = book.chapters.iter().map(|c| c.html.len() + c.title.len() + 24).sum::<usize>()
        + book.metadata.cover_data_url.as_ref().map(|s| s.len()).unwrap_or(0)
        + 256;
    let mut out = Vec::with_capacity(approx_size);

    push_str_bin(&mut out, &book.metadata.title);
    push_str_bin(&mut out, &book.metadata.author);
    push_str_bin(&mut out, &book.metadata.language);
    push_str_bin(&mut out, &book.metadata.format);
    push_str_bin(&mut out, book.metadata.cover_data_url.as_deref().unwrap_or(""));

    out.extend_from_slice(&(book.chapters.len() as u32).to_le_bytes());
    for ch in &book.chapters {
        push_str_bin(&mut out, &ch.id);
        push_str_bin(&mut out, &ch.title);
        push_str_bin(&mut out, &ch.html);
    }

    Ok(out)
}

#[wasm_bindgen]
pub fn detect_book_format(filename: &str, data: &[u8]) -> String {
    parsers::detect_format(filename, data).to_string()
}

#[wasm_bindgen]
pub fn transform_bionic_html(html: &str, fixation: f32, saccade: usize) -> String {
    typography::apply_bionic_html(html, fixation, saccade)
}

#[wasm_bindgen]
pub fn chunk_paragraphs_html(html: &str, max_sentences: usize) -> String {
    typography::chunk_long_paragraphs(html, max_sentences)
}

#[wasm_bindgen]
pub fn beeline_rgb_bytes(
    line_indices: &[u32],
    progresses: &[f32],
    palette: &str,
    dark_mode: bool,
) -> Vec<u8> {
    typography::compute_beeline_rgb_bytes(line_indices, progresses, palette, dark_mode)
}

#[wasm_bindgen]
pub fn search_book_json(chapters_json: &str, query: &str) -> Result<String, JsValue> {
    let chapters: Vec<String> = serde_json::from_str(chapters_json)
        .map_err(|e| JsValue::from_str(&format!("Ошибка JSON глав: {}", e)))?;
    let q_lower = query.trim().to_lowercase();
    let mut hits = Vec::new();
    if !q_lower.is_empty() {
        for (idx, html) in chapters.iter().enumerate() {
            if let Some(hit) = search::search_chapter_html(idx, html, &q_lower) {
                hits.push(hit);
                if hits.len() >= 80 {
                    break;
                }
            }
        }
    }
    serde_json::to_string(&hits)
        .map_err(|e| JsValue::from_str(&format!("Ошибка сериализации поиска: {}", e)))
}

#[wasm_bindgen]
pub fn wasm_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0) * 65536
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

#[wasm_bindgen]
pub fn engine_version() -> String {
    "Lumina Rust/WASM v6.5 · Mobile iOS/Android".to_string()
}

/// Extracts [[wiki-links]], #tags, Q::A cards, and {{cloze}} cards from a Markdown note.
#[wasm_bindgen]
pub fn analyze_note_json(md: &str) -> Result<String, JsValue> {
    let res = notes::analyze_markdown_note(md);
    serde_json::to_string(&res)
        .map_err(|e| JsValue::from_str(&format!("Ошибка анализа заметки: {}", e)))
}

#[wasm_bindgen]
pub fn highlight_dialogues_html(html: &str) -> String {
    typography::highlight_dialogues_html(html)
}

/// Softly highlights logical discourse markers (however, therefore, однако, следовательно...)
/// and numeric/date anchors so dense non-fiction and complex literature reveal their structure.
#[wasm_bindgen]
pub fn highlight_anchors_html(html: &str) -> String {
    typography::highlight_anchors_html(html)
}
