use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookMetadata {
    pub title: String,
    pub author: String,
    pub language: String,
    pub format: String,
    pub cover_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Chapter {
    pub id: String,
    pub title: String,
    pub html: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Book {
    pub metadata: BookMetadata,
    pub chapters: Vec<Chapter>,
}

impl Book {
    pub fn fallback(title: String, format: &str, html: String) -> Self {
        Self {
            metadata: BookMetadata {
                title,
                author: String::new(),
                language: String::new(),
                format: format.to_string(),
                cover_data_url: None,
            },
            chapters: vec![Chapter {
                id: "ch-0".to_string(),
                title: "Начало".to_string(),
                html,
            }],
        }
    }
}

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn filename_stem(filename: &str) -> String {
    let base = filename.rsplit(['/', '\\']).next().unwrap_or(filename);
    if let Some(stripped) = base.strip_suffix(".fb2.zip") {
        return stripped.to_string();
    }
    match base.rfind('.') {
        Some(idx) if idx > 0 => base[..idx].to_string(),
        _ => base.to_string(),
    }
}

/// Zero-allocation ASCII case-insensitive substring search returning byte offset in `haystack`.
#[inline]
pub fn find_ascii_ignore_case(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return Some(0);
    }
    if n.len() > h.len() {
        return None;
    }
    h.windows(n.len()).position(|w| w.eq_ignore_ascii_case(n))
}

#[inline]
pub fn contains_ascii_ignore_case(haystack: &str, needle: &str) -> bool {
    find_ascii_ignore_case(haystack, needle).is_some()
}

/// Detects accidental raw base64 font/image dumps or binary gibberish leaked into text nodes.
/// Zero heap allocations on normal paragraphs.
pub fn is_gibberish_blob(input: &str) -> bool {
    let trimmed = input.trim();
    if trimmed.len() < 80 {
        return false;
    }
    for token in trimmed.split_whitespace() {
        if token.len() >= 80
            && !token.starts_with("http://")
            && !token.starts_with("https://")
            && token.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || b == b'+'
                    || b == b'/'
                    || b == b'='
                    || b == b'_'
                    || b == b'-'
            })
        {
            return true;
        }
    }
    contains_ascii_ignore_case(trimmed, "@font-face")
        || contains_ascii_ignore_case(trimmed, "data:font/")
        || contains_ascii_ignore_case(trimmed, "data:application/font")
        || contains_ascii_ignore_case(trimmed, "base64,")
}
