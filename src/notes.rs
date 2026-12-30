use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Serialize)]
pub struct ExtractedCard {
    pub local_key: String,
    pub front: String,
    pub back: String,
}

#[derive(Debug, Serialize)]
pub struct NoteAnalysis {
    pub links: Vec<String>,
    pub tags: Vec<String>,
    pub cards: Vec<ExtractedCard>,
}

/// Stable 64-bit FNV-1a hash over normalized card prompt text so inserting or deleting
/// lines above a card never shifts its key or resets SM-2 spaced repetition history.
fn stable_card_hash(prefix: &str, text: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for ch in text.chars() {
        if ch.is_whitespace() {
            hash ^= b' ' as u64;
            hash = hash.wrapping_mul(0x100000001b3);
            continue;
        }
        for lc in ch.to_lowercase() {
            let mut buf = [0u8; 4];
            for &b in lc.encode_utf8(&mut buf).as_bytes() {
                hash ^= b as u64;
                hash = hash.wrapping_mul(0x100000001b3);
            }
        }
    }
    format!("{}-{:016x}", prefix, hash)
}

fn next_unique_key(base: String, seen: &mut HashMap<String, usize>) -> String {
    let count = seen.entry(base.clone()).or_insert(0);
    *count += 1;
    if *count == 1 {
        base
    } else {
        format!("{}-{}", base, *count)
    }
}

/// Parses a Markdown note in Rust/WASM and extracts:
/// - [[Wiki Links]]
/// - #tags
/// - `Question :: Answer` flashcards
/// - `{{cloze deletion}}` flashcards
pub fn analyze_markdown_note(md: &str) -> NoteAnalysis {
    let mut links: Vec<String> = Vec::new();
    let mut tags: Vec<String> = Vec::new();
    let mut cards: Vec<ExtractedCard> = Vec::new();
    let mut seen_keys: HashMap<String, usize> = HashMap::new();

    let mut in_fence = false;
    let mut filtered_lines: Vec<&str> = Vec::new();
    for raw_line in md.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if !in_fence {
            filtered_lines.push(raw_line);
        }
    }
    let filtered_md = filtered_lines.join("\n");

    extract_wiki_links(&filtered_md, &mut links);
    extract_hashtags(&filtered_md, &mut tags);

    for raw_line in filtered_lines {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }

        // 1) Question :: Answer syntax
        if let Some(sep) = line.find("::") {
            let front = line[..sep].trim().trim_start_matches(['-', '*', '•', ' ']);
            let back = line[sep + 2..].trim();
            if !front.is_empty() && !back.is_empty() {
                let key = next_unique_key(stable_card_hash("qa", front), &mut seen_keys);
                cards.push(ExtractedCard {
                    local_key: key,
                    front: front.to_string(),
                    back: back.to_string(),
                });
                continue;
            }
        }

        // 2) {{cloze}} deletion syntax
        if line.contains("{{") && line.contains("}}") {
            let mut cursor = 0usize;
            while let Some(rel_s) = line[cursor..].find("{{") {
                let start = cursor + rel_s;
                let inner_start = start + 2;
                if let Some(rel_e) = line[inner_start..].find("}}") {
                    let end = inner_start + rel_e;
                    let answer = line[inner_start..end].trim();
                    if !answer.is_empty() {
                        let mut prompt = String::with_capacity(line.len());
                        prompt.push_str(&line[..start]);
                        prompt.push_str("[ ___ ]");
                        prompt.push_str(&line[end + 2..]);
                        let clean_prompt = prompt.replace("{{", "").replace("}}", "");
                        let trimmed_prompt = clean_prompt.trim().to_string();
                        let key = next_unique_key(
                            stable_card_hash("cl", &trimmed_prompt),
                            &mut seen_keys,
                        );
                        cards.push(ExtractedCard {
                            local_key: key,
                            front: trimmed_prompt,
                            back: answer.to_string(),
                        });
                    }
                    cursor = end + 2;
                } else {
                    break;
                }
            }
        }
    }

    NoteAnalysis { links, tags, cards }
}

fn extract_wiki_links(md: &str, out: &mut Vec<String>) {
    let mut pos = 0usize;
    while let Some(rel_s) = md[pos..].find("[[") {
        let start = pos + rel_s + 2;
        if let Some(rel_e) = md[start..].find("]]") {
            let link = md[start..start + rel_e].trim();
            if !link.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(link)) {
                out.push(link.to_string());
            }
            pos = start + rel_e + 2;
        } else {
            break;
        }
    }
}

fn extract_hashtags(md: &str, out: &mut Vec<String>) {
    for token in md.split_whitespace() {
        if let Some(rest) = token.strip_prefix('#') {
            let tag: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            let is_hex_color = matches!(tag.len(), 3 | 6 | 8)
                && tag.bytes().all(|b| b.is_ascii_hexdigit())
                && tag.bytes().any(|b| b.is_ascii_digit());
            if !tag.is_empty() && !is_hex_color && !out.iter().any(|x| x.eq_ignore_ascii_case(&tag)) {
                out.push(tag);
            }
        }
    }
}
