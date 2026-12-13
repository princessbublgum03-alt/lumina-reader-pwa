use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct SearchHit {
    pub chapter_index: usize,
    pub snippet: String,
    pub match_count: usize,
}

/// Strips HTML tags and decodes common entities into plain text, then searches case-insensitively.
/// Uses safe UTF-8 boundaries directly on the matched lowercase string to prevent Unicode case-folding offset mismatches.
pub fn search_chapter_html(chapter_index: usize, html: &str, query_lower: &str) -> Option<SearchHit> {
    if query_lower.is_empty() {
        return None;
    }

    let plain = strip_html_tags(html);
    let plain_lower = plain.to_lowercase();

    let first_pos = plain_lower.find(query_lower)?;
    let match_count = plain_lower.matches(query_lower).count();

    // If lowercase preserved byte length (true for almost all Latin/Cyrillic text), slice original case;
    // otherwise safely slice `plain_lower` so byte offsets are guaranteed valid.
    let src: &str = if plain_lower.len() == plain.len() {
        &plain
    } else {
        &plain_lower
    };

    let start_approx = first_pos.saturating_sub(50);
    let end_approx = (first_pos + query_lower.len() + 70).min(src.len());

    let mut start = start_approx;
    while start < src.len() && !src.is_char_boundary(start) {
        start += 1;
    }
    let mut end = end_approx;
    while end > start && !src.is_char_boundary(end) {
        end -= 1;
    }

    let mut snippet = String::with_capacity(end.saturating_sub(start) + 8);
    if start > 0 {
        snippet.push('…');
    }
    snippet.push_str(src[start..end].trim());
    if end < src.len() {
        snippet.push('…');
    }

    Some(SearchHit {
        chapter_index,
        snippet,
        match_count,
    })
}

fn decode_entity(entity: &str) -> Option<&'static str> {
    match entity {
        "nbsp" => Some(" "),
        "amp" => Some("&"),
        "lt" => Some("<"),
        "gt" => Some(">"),
        "quot" => Some("\""),
        "apos" | "#39" | "#x27" => Some("'"),
        "mdash" | "#8212" => Some("—"),
        "ndash" | "#8211" => Some("–"),
        "laquo" => Some("«"),
        "raquo" => Some("»"),
        "hellip" => Some("…"),
        "ldquo" => Some("“"),
        "rdquo" => Some("”"),
        _ => None,
    }
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut in_tag = false;
    let mut last_was_space = true;

    while i < len {
        let b = bytes[i];
        if in_tag {
            if b == b'>' {
                in_tag = false;
                if !last_was_space {
                    out.push(' ');
                    last_was_space = true;
                }
            }
            i += 1;
            continue;
        }

        if b == b'<' {
            in_tag = true;
            i += 1;
            continue;
        }

        if b == b'&' {
            let max_end = (i + 12).min(len);
            let mut j = i + 1;
            while j < max_end && bytes[j] != b';' && !bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < max_end && bytes[j] == b';' {
                if let Some(decoded) = decode_entity(&html[i + 1..j]) {
                    if decoded == " " {
                        if !last_was_space {
                            out.push(' ');
                            last_was_space = true;
                        }
                    } else {
                        out.push_str(decoded);
                        last_was_space = false;
                    }
                    i = j + 1;
                    continue;
                }
            }
        }

        let ch = html[i..].chars().next().unwrap();
        if ch.is_whitespace() {
            if !last_was_space {
                out.push(' ');
                last_was_space = true;
            }
        } else {
            out.push(ch);
            last_was_space = false;
        }
        i += ch.len_utf8();
    }
    out
}
