/// Zero-Vec<char> streaming Bionic Reading HTML transformer.
pub fn apply_bionic_html(html: &str, fixation: f32, saccade: usize) -> String {
    let fixation = fixation.clamp(0.25, 0.75);
    let saccade = saccade.max(1);

    let mut out = String::with_capacity(html.len() + html.len() / 2);
    let mut in_tag = false;
    let mut skip_depth: usize = 0;
    let mut tag_start: usize = 0;
    let mut text_start: usize = 0;
    let mut word_counter: usize = 0;

    for (idx, ch) in html.char_indices() {
        if in_tag {
            if ch == '>' {
                let tag_end = idx + 1;
                let tag = &html[tag_start..tag_end];
                out.push_str(tag);
                update_skip_depth(tag, &mut skip_depth);
                in_tag = false;
                text_start = tag_end;
            }
        } else if ch == '<' {
            if idx > text_start {
                let seg = &html[text_start..idx];
                if skip_depth == 0 {
                    process_bionic_text(seg, fixation, saccade, &mut word_counter, &mut out);
                } else {
                    out.push_str(seg);
                }
            }
            in_tag = true;
            tag_start = idx;
        }
    }

    if in_tag {
        out.push_str(&html[tag_start..]);
    } else if text_start < html.len() {
        let seg = &html[text_start..];
        if skip_depth == 0 {
            process_bionic_text(seg, fixation, saccade, &mut word_counter, &mut out);
        } else {
            out.push_str(seg);
        }
    }

    out
}

#[inline]
fn update_skip_depth(tag: &str, skip_depth: &mut usize) {
    let bytes = tag.as_bytes();
    if bytes.len() < 4 {
        return;
    }
    let is_close = bytes[1] == b'/';
    let is_self_close = bytes[bytes.len() - 2] == b'/';
    let name_start = if is_close { 2 } else { 1 };
    let rest = &tag[name_start..];
    let name_end = rest
        .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .unwrap_or(rest.len());
    let name = &rest[..name_end];

    let is_skip = name.eq_ignore_ascii_case("script")
        || name.eq_ignore_ascii_case("style")
        || name.eq_ignore_ascii_case("code")
        || name.eq_ignore_ascii_case("pre");

    if is_skip {
        if is_close {
            *skip_depth = skip_depth.saturating_sub(1);
        } else if !is_self_close {
            *skip_depth += 1;
        }
    }
}

fn process_bionic_text(
    text: &str,
    fixation: f32,
    saccade: usize,
    word_counter: &mut usize,
    out: &mut String,
) {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if bytes[i] == b'&' {
            let max_end = (i + 12).min(len);
            let mut j = i + 1;
            while j < max_end && bytes[j] != b';' && !bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < max_end && bytes[j] == b';' {
                out.push_str(&text[i..=j]);
                i = j + 1;
                continue;
            }
        }

        let ch = text[i..].chars().next().unwrap();
        if ch.is_alphabetic() {
            let word_start = i;
            let mut char_count = 0usize;
            while i < len {
                let c = text[i..].chars().next().unwrap();
                if c.is_alphabetic() || c == '\u{0301}' || c == '’' || c == '\'' {
                    char_count += 1;
                    i += c.len_utf8();
                } else {
                    break;
                }
            }

            let word = &text[word_start..i];
            let apply = (*word_counter % saccade) == 0;
            *word_counter += 1;

            if apply && char_count > 0 {
                let bold_chars = if char_count <= 1 {
                    1
                } else if char_count <= 3 {
                    ((char_count as f32) * fixation).ceil().max(1.0) as usize
                } else {
                    ((char_count as f32) * fixation)
                        .round()
                        .clamp(1.0, (char_count - 1) as f32) as usize
                };

                let split_byte = word
                    .char_indices()
                    .nth(bold_chars)
                    .map(|(b, _)| b)
                    .unwrap_or(word.len());

                out.push_str("<b class=\"br-lead\">");
                out.push_str(&word[..split_byte]);
                out.push_str("</b>");
                if split_byte < word.len() {
                    out.push_str(&word[split_byte..]);
                }
            } else {
                out.push_str(word);
            }
        } else {
            out.push(ch);
            i += ch.len_utf8();
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
    }

    #[inline]
    fn lerp(a: Self, b: Self, t: f32) -> Self {
        let t = t.clamp(0.0, 1.0);
        Self {
            r: (a.r as f32 + (b.r as f32 - a.r as f32) * t).round() as u8,
            g: (a.g as f32 + (b.g as f32 - a.g as f32) * t).round() as u8,
            b: (a.b as f32 + (b.b as f32 - a.b as f32) * t).round() as u8,
        }
    }
}

#[inline]
fn palette_endpoints(palette: &str, dark_mode: bool) -> (Rgb, Rgb, Rgb) {
    let base = if dark_mode {
        Rgb::new(230, 232, 238)
    } else {
        Rgb::new(28, 30, 35)
    };

    let (color_a, color_b) = match palette {
        "bright" => {
            if dark_mode {
                (Rgb::new(96, 165, 250), Rgb::new(244, 114, 182))
            } else {
                (Rgb::new(0, 102, 255), Rgb::new(217, 0, 108))
            }
        }
        "ocean" => {
            if dark_mode {
                (Rgb::new(56, 189, 248), Rgb::new(52, 211, 153))
            } else {
                (Rgb::new(2, 106, 167), Rgb::new(13, 148, 136))
            }
        }
        "sunset" => {
            if dark_mode {
                (Rgb::new(251, 146, 60), Rgb::new(192, 132, 252))
            } else {
                (Rgb::new(194, 65, 12), Rgb::new(126, 34, 206))
            }
        }
        "grayscale" => {
            if dark_mode {
                (Rgb::new(148, 163, 184), Rgb::new(248, 250, 252))
            } else {
                (Rgb::new(100, 116, 139), Rgb::new(15, 23, 42))
            }
        }
        "night" => (Rgb::new(129, 140, 248), Rgb::new(45, 212, 191)),
        _ => {
            if dark_mode {
                (Rgb::new(96, 165, 250), Rgb::new(248, 113, 113))
            } else {
                (Rgb::new(26, 86, 219), Rgb::new(185, 28, 28))
            }
        }
    };

    (color_a, base, color_b)
}

pub fn compute_beeline_rgb_bytes(
    line_indices: &[u32],
    progresses: &[f32],
    palette: &str,
    dark_mode: bool,
) -> Vec<u8> {
    let count = line_indices.len().min(progresses.len());
    let (color_a, base, color_b) = palette_endpoints(palette, dark_mode);
    let mut out = Vec::with_capacity(count * 3);

    for i in 0..count {
        let (start, end) = if (line_indices[i] & 1) == 0 {
            (color_a, color_b)
        } else {
            (color_b, color_a)
        };
        let p = progresses[i].clamp(0.0, 1.0);
        let rgb = if p < 0.5 {
            Rgb::lerp(start, base, p * 2.0)
        } else {
            Rgb::lerp(base, end, (p - 0.5) * 2.0)
        };
        out.push(rgb.r);
        out.push(rgb.g);
        out.push(rgb.b);
    }

    out
}

/// Splits long "wall-of-text" <p>...</p> blocks into shorter, airy 2-3 sentence paragraphs
/// while respecting inline tag nesting (never splits inside open <em>, <strong>, <a>, etc.).
pub fn chunk_long_paragraphs(html: &str, max_sentences: usize) -> String {
    let max_sentences = max_sentences.clamp(1, 5);
    let mut out = String::with_capacity(html.len() + html.len() / 16);
    let mut pos = 0usize;
    let len = html.len();

    while pos < len {
        if let Some(rel_open) = html[pos..].find("<p>") {
            let p_start = pos + rel_open;
            out.push_str(&html[pos..p_start]);
            let inner_start = p_start + 3;
            if let Some(rel_close) = html[inner_start..].find("</p>") {
                let inner_end = inner_start + rel_close;
                let inner = &html[inner_start..inner_end];
                if inner.len() > 340 {
                    emit_chunked_paragraph(inner, max_sentences, &mut out);
                } else {
                    out.push_str("<p>");
                    out.push_str(inner);
                    out.push_str("</p>");
                }
                pos = inner_end + 4;
                continue;
            }
        }
        out.push_str(&html[pos..]);
        break;
    }

    out
}

#[inline]
fn update_inline_depth(tag: &str, inline_depth: &mut usize) {
    let bytes = tag.as_bytes();
    if bytes.len() < 3 {
        return;
    }
    if bytes[1] == b'!' || bytes[1] == b'?' {
        return;
    }
    let is_close = bytes[1] == b'/';
    let is_self_close = bytes[bytes.len() - 2] == b'/';
    if is_self_close {
        return;
    }
    let name_start = if is_close { 2 } else { 1 };
    let rest = &tag[name_start..];
    let name_end = rest
        .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .unwrap_or(rest.len());
    let name = &rest[..name_end];
    if name.eq_ignore_ascii_case("br")
        || name.eq_ignore_ascii_case("img")
        || name.eq_ignore_ascii_case("hr")
        || name.eq_ignore_ascii_case("wbr")
    {
        return;
    }
    if is_close {
        *inline_depth = inline_depth.saturating_sub(1);
    } else {
        *inline_depth += 1;
    }
}

fn emit_chunked_paragraph(inner: &str, max_sentences: usize, out: &mut String) {
    let mut in_tag = false;
    let mut tag_start = 0usize;
    let mut inline_depth = 0usize;
    let mut sentence_count = 0usize;
    let mut seg_start = 0usize;
    let mut prev_punct = false;
    let mut emitted = false;

    for (idx, ch) in inner.char_indices() {
        if in_tag {
            if ch == '>' {
                let tag = &inner[tag_start..=idx];
                update_inline_depth(tag, &mut inline_depth);
                in_tag = false;
            }
            continue;
        }
        if ch == '<' {
            in_tag = true;
            tag_start = idx;
            prev_punct = false;
            continue;
        }
        if prev_punct && ch.is_whitespace() && inline_depth == 0 {
            sentence_count += 1;
            prev_punct = false;
            if sentence_count >= max_sentences && idx > seg_start + 100 && inner.len() - idx > 80 {
                let chunk = inner[seg_start..idx].trim();
                if !chunk.is_empty() {
                    out.push_str("<p class=\"chunk-p\">");
                    out.push_str(chunk);
                    out.push_str("</p>");
                    emitted = true;
                }
                seg_start = idx + ch.len_utf8();
                sentence_count = 0;
            }
        } else {
            prev_punct = matches!(ch, '.' | '!' | '?' | '…');
        }
    }

    let tail = inner[seg_start..].trim();
    if !tail.is_empty() {
        if emitted {
            out.push_str("<p class=\"chunk-p\">");
        } else {
            out.push_str("<p>");
        }
        out.push_str(tail);
        out.push_str("</p>");
    }
}

/// Marks dialogue paragraphs (starting with —, –, -, «, “, or ") with class="dlg-p",
/// supporting both plain <p> and already-classed paragraphs such as <p class="chunk-p">.
pub fn highlight_dialogues_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len() + html.len() / 16);
    let mut pos = 0usize;
    let len = html.len();
    let bytes = html.as_bytes();

    while pos < len {
        if let Some(rel) = html[pos..].find("<p") {
            let p_start = pos + rel;
            let after_p = p_start + 2;
            // Ensure this is <p> or <p ...>, not <pre> or <param>
            if after_p < len && (bytes[after_p] == b'>' || bytes[after_p].is_ascii_whitespace()) {
                if let Some(rel_gt) = html[after_p..].find('>') {
                    let tag_end = after_p + rel_gt + 1;
                    let open_tag = &html[p_start..tag_end];
                    let trimmed = html[tag_end..].trim_start();
                    let is_dlg = trimmed.starts_with('—')
                        || trimmed.starts_with('–')
                        || trimmed.starts_with('−')
                        || trimmed.starts_with("- ")
                        || trimmed.starts_with('«')
                        || trimmed.starts_with('“')
                        || trimmed.starts_with('"')
                        || trimmed.starts_with("&laquo;")
                        || trimmed.starts_with("&mdash;")
                        || trimmed.starts_with("&quot;");

                    out.push_str(&html[pos..p_start]);
                    if is_dlg && !open_tag.contains("dlg-p") {
                        if open_tag == "<p>" {
                            out.push_str("<p class=\"dlg-p\">");
                        } else if let Some(cpos) = open_tag.find("class=\"") {
                            let insert_at = cpos + 7;
                            out.push_str(&open_tag[..insert_at]);
                            out.push_str("dlg-p ");
                            out.push_str(&open_tag[insert_at..]);
                        } else {
                            out.push_str(&open_tag[..open_tag.len() - 1]);
                            out.push_str(" class=\"dlg-p\">");
                        }
                    } else {
                        out.push_str(open_tag);
                    }
                    pos = tag_end;
                    continue;
                }
            }
            out.push_str(&html[pos..after_p]);
            pos = after_p;
        } else {
            out.push_str(&html[pos..]);
            break;
        }
    }
    out
}


/// Softly highlights structural logic/transition markers (однако, следовательно, because, however...)
/// and numeric/date anchors (years, percentages, figures) to help ADHD readers parse dense literature.
pub fn highlight_anchors_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len() + html.len() / 8);
    let mut in_tag = false;
    let mut skip_depth: usize = 0;
    let mut tag_start: usize = 0;
    let mut text_start: usize = 0;

    for (idx, ch) in html.char_indices() {
        if in_tag {
            if ch == '>' {
                let tag_end = idx + 1;
                let tag = &html[tag_start..tag_end];
                out.push_str(tag);
                update_skip_depth(tag, &mut skip_depth);
                in_tag = false;
                text_start = tag_end;
            }
        } else if ch == '<' {
            if idx > text_start {
                let seg = &html[text_start..idx];
                if skip_depth == 0 {
                    process_anchors_text(seg, &mut out);
                } else {
                    out.push_str(seg);
                }
            }
            in_tag = true;
            tag_start = idx;
        }
    }

    if in_tag {
        out.push_str(&html[tag_start..]);
    } else if text_start < html.len() {
        let seg = &html[text_start..];
        if skip_depth == 0 {
            process_anchors_text(seg, &mut out);
        } else {
            out.push_str(seg);
        }
    }

    out
}

fn is_logic_anchor(word_lower: &str) -> bool {
    matches!(
        word_lower,
        "однако"
            | "следовательно"
            | "поэтому"
            | "напротив"
            | "наоборот"
            | "во-первых"
            | "во-вторых"
            | "в-третьих"
            | "главное"
            | "важно"
            | "например"
            | "именно"
            | "поскольку"
            | "несмотря"
            | "впрочем"
            | "итак"
            | "значит"
            | "вывод"
            | "причина"
            | "следствие"
            | "противоречие"
            | "определение"
            | "ключевой"
            | "ключевая"
            | "ключевое"
            | "however"
            | "therefore"
            | "because"
            | "although"
            | "consequently"
            | "nevertheless"
            | "crucially"
            | "importantly"
            | "specifically"
            | "instead"
            | "firstly"
            | "secondly"
            | "finally"
            | "whereas"
            | "moreover"
            | "thus"
            | "hence"
    )
}

fn process_anchors_text(text: &str, out: &mut String) {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut lower_buf = String::with_capacity(40);

    while i < len {
        // Preserve HTML entities intact
        if bytes[i] == b'&' {
            let max_end = (i + 12).min(len);
            let mut j = i + 1;
            while j < max_end && bytes[j] != b';' && !bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < max_end && bytes[j] == b';' {
                out.push_str(&text[i..=j]);
                i = j + 1;
                continue;
            }
        }

        let ch = text[i..].chars().next().unwrap();
        if ch.is_alphabetic() {
            let start = i;
            while i < len {
                let c = text[i..].chars().next().unwrap();
                if c.is_alphabetic() || c == '-' {
                    i += c.len_utf8();
                } else {
                    break;
                }
            }
            let word = &text[start..i];
            if word.len() >= 4 && word.len() <= 36 {
                lower_buf.clear();
                for lc in word.chars().flat_map(|c| c.to_lowercase()) {
                    lower_buf.push(lc);
                }
                if is_logic_anchor(&lower_buf) {
                    out.push_str("<span class=\"anchor-logic\">");
                    out.push_str(word);
                    out.push_str("</span>");
                    continue;
                }
            }
            out.push_str(word);
        } else if ch.is_ascii_digit() {
            let start = i;
            let mut digit_count = 0usize;
            while i < len {
                let c = text[i..].chars().next().unwrap();
                if c.is_ascii_digit() || c == '%' || c == '.' || c == ',' || c == '-' {
                    if c.is_ascii_digit() {
                        digit_count += 1;
                    }
                    i += c.len_utf8();
                } else {
                    break;
                }
            }
            // Trim trailing punctuation like period at end of sentence
            let mut end = i;
            while end > start && matches!(bytes[end - 1], b'.' | b',' | b'-') {
                end -= 1;
            }
            let token = &text[start..end];
            if digit_count >= 2 || token.ends_with('%') {
                out.push_str("<span class=\"anchor-num\">");
                out.push_str(token);
                out.push_str("</span>");
            } else {
                out.push_str(token);
            }
            if end < i {
                out.push_str(&text[end..i]);
            }
        } else {
            out.push(ch);
            i += ch.len_utf8();
        }
    }
}
