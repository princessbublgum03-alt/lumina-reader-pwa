use std::collections::HashMap;
use std::io::{Cursor, Read};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use encoding_rs::{Encoding, UTF_16BE, UTF_16LE};
use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

use crate::models::{escape_html, filename_stem, is_gibberish_blob, Book, BookMetadata, Chapter};

const MAX_CHAPTER_BYTES: usize = 42_000;
const MAX_EPUB_ENTRIES: usize = 50_000;

pub fn parse_epub(data: &[u8], filename: &str) -> Result<Book, String> {
    let cursor = Cursor::new(data);
    let mut archive = ZipArchive::new(cursor).map_err(|e| format!("Ошибка EPUB архива: {}", e))?;
    if archive.len() > MAX_EPUB_ENTRIES {
        return Err("EPUB-архив содержит слишком много файлов (лимит 50 000)".to_string());
    }

    let entry_cap = archive.len();
    let mut zip_index: HashMap<String, usize> = HashMap::with_capacity(entry_cap);
    let mut all_names: Vec<String> = Vec::with_capacity(entry_cap);
    let mut first_opf: Option<String> = None;
    let mut first_ncx: Option<String> = None;

    for i in 0..archive.len() {
        if let Ok(file) = archive.by_index(i) {
            let raw_name = file.name().replace('\\', "/");
            let norm = normalize_zip_key(&raw_name);
            if first_opf.is_none() && norm.ends_with(".opf") {
                first_opf = Some(raw_name.clone());
            }
            if first_ncx.is_none() && norm.ends_with(".ncx") {
                first_ncx = Some(raw_name.clone());
            }
            zip_index.insert(norm.clone(), i);
            let decoded_key = normalize_zip_key(&percent_decode(&raw_name));
            zip_index.entry(decoded_key).or_insert(i);
            all_names.push(raw_name);
        }
    }

    let container_xml = read_zip_text(&mut archive, &zip_index, "META-INF/container.xml")
        .unwrap_or_default();
    let opf_path = extract_opf_path(&container_xml).or(first_opf);

    let (mut meta, manifest, spine, cover_id, nav_href, ncx_href, opf_dir) =
        if let Some(ref opf_p) = opf_path {
            let dir = match opf_p.rfind('/') {
                Some(idx) => opf_p[..=idx].to_string(),
                None => String::new(),
            };
            let opf_xml = read_zip_text(&mut archive, &zip_index, opf_p).unwrap_or_default();
            let (m, man, sp, cid, nav, ncx) = parse_opf(&opf_xml, filename);
            (m, man, sp, cid, nav, ncx, dir)
        } else {
            (
                BookMetadata {
                    title: filename_stem(filename),
                    author: String::new(),
                    language: String::new(),
                    format: "EPUB".to_string(),
                    cover_data_url: None,
                },
                HashMap::new(),
                Vec::new(),
                None,
                None,
                None,
                String::new(),
            )
        };

    let mut toc_titles: HashMap<String, String> = HashMap::new();
    if let Some(ref nav_rel) = nav_href {
        let nav_full = resolve_relative_path(&opf_dir, nav_rel);
        let nav_dir = dir_of(&nav_full);
        if let Some(nav_xml) = read_zip_text(&mut archive, &zip_index, &nav_full) {
            parse_nav_toc(&nav_xml, nav_dir, &mut toc_titles);
        }
    }
    if toc_titles.is_empty() {
        let ncx_full = ncx_href
            .as_deref()
            .map(|r| resolve_relative_path(&opf_dir, r))
            .or(first_ncx);
        if let Some(ncx_path) = ncx_full {
            let ncx_dir = dir_of(&ncx_path);
            if let Some(ncx_xml) = read_zip_text(&mut archive, &zip_index, &ncx_path) {
                parse_ncx_toc(&ncx_xml, ncx_dir, &mut toc_titles);
            }
        }
    }

    let mut image_mimes: HashMap<String, String> = HashMap::new();
    let mut image_by_basename: HashMap<String, (String, String)> = HashMap::new();

    for (_id, (href, mime)) in &manifest {
        if let Some(safe_mime) = sanitize_image_mime(mime) {
            let full = normalize_zip_key(&resolve_relative_path(&opf_dir, href));
            image_mimes.insert(full.clone(), safe_mime.to_string());
            if let Some(fname) = full.rsplit('/').next() {
                image_by_basename
                    .entry(fname.to_string())
                    .or_insert((full, safe_mime.to_string()));
            }
        }
    }
    for raw in &all_names {
        let key = normalize_zip_key(raw);
        if let Some(mime) = guess_image_mime(&key) {
            image_mimes.entry(key.clone()).or_insert_with(|| mime.to_string());
            if let Some(fname) = key.rsplit('/').next() {
                image_by_basename
                    .entry(fname.to_string())
                    .or_insert_with(|| (key, mime.to_string()));
            }
        }
    }

    let mut image_cache: HashMap<String, String> = HashMap::new();

    if let Some(cid) = cover_id {
        if let Some((href, mime)) = manifest.get(&cid) {
            let full_path = resolve_relative_path(&opf_dir, href);
            if let Some(bytes) = read_zip_bytes_capped(&mut archive, &zip_index, &full_path, 1_500_000) {
                let m = sanitize_image_mime(mime)
                    .or_else(|| guess_image_mime(&full_path))
                    .unwrap_or("image/jpeg");
                meta.cover_data_url = Some(format!("data:{};base64,{}", m, STANDARD.encode(&bytes)));
            }
        }
    }
    if meta.cover_data_url.is_none() {
        for (path, mime) in &image_mimes {
            if path.contains("cover") {
                if let Some(bytes) = read_zip_bytes_capped(&mut archive, &zip_index, path, 1_500_000) {
                    let m = sanitize_image_mime(mime).unwrap_or("image/jpeg");
                    meta.cover_data_url =
                        Some(format!("data:{};base64,{}", m, STANDARD.encode(&bytes)));
                    break;
                }
            }
        }
    }

    let mut chapter_paths: Vec<String> = Vec::new();
    for idref in &spine {
        if let Some((href, _mime)) = manifest.get(idref) {
            let clean_href = strip_fragment(href);
            chapter_paths.push(resolve_relative_path(&opf_dir, clean_href));
        }
    }
    if chapter_paths.is_empty() {
        let mut fallback: Vec<String> = all_names
            .iter()
            .filter(|n| {
                let l = n.to_lowercase();
                (l.ends_with(".xhtml") || l.ends_with(".html") || l.ends_with(".htm"))
                    && !l.contains("toc")
                    && !l.contains("nav")
            })
            .cloned()
            .collect();
        fallback.sort();
        chapter_paths = fallback;
    }

    let mut chapters = Vec::with_capacity(chapter_paths.len());
    for (idx, full_path) in chapter_paths.iter().enumerate() {
        let chapter_dir = dir_of(full_path);
        let norm_path = normalize_zip_key(full_path);

        if let Some(xhtml) = read_zip_text(&mut archive, &zip_index, full_path) {
            let (heading_title, body_html) = extract_xhtml_body(
                &xhtml,
                chapter_dir,
                &mut archive,
                &zip_index,
                &image_mimes,
                &image_by_basename,
                &mut image_cache,
            );

            if !body_html.trim().is_empty() {
                let toc_title = toc_titles
                    .get(&norm_path)
                    .or_else(|| {
                        norm_path
                            .rsplit('/')
                            .next()
                            .and_then(|base| toc_titles.get(base))
                    })
                    .cloned()
                    .unwrap_or_default();

                let base_title = if !toc_title.is_empty() {
                    toc_title
                } else if !heading_title.is_empty() {
                    heading_title
                } else {
                    format!("Глава {}", chapters.len() + 1)
                };

                if visible_text_len(&body_html) > MAX_CHAPTER_BYTES {
                    let parts = split_large_html(&body_html, MAX_CHAPTER_BYTES);
                    let total_parts = parts.len();
                    for (p_idx, part_html) in parts.into_iter().enumerate() {
                        let part_title = if total_parts > 1 {
                            format!("{} ({}/{})", base_title, p_idx + 1, total_parts)
                        } else {
                            base_title.clone()
                        };
                        chapters.push(Chapter {
                            id: format!("epub-{}-{}", idx, p_idx),
                            title: part_title,
                            html: part_html,
                        });
                    }
                } else {
                    chapters.push(Chapter {
                        id: format!("epub-{}", idx),
                        title: base_title,
                        html: body_html,
                    });
                }
            }
        }
    }

    if chapters.is_empty() {
        return Err("В EPUB не найдено читаемых глав (возможно, файл защищён DRM)".to_string());
    }

    Ok(Book {
        metadata: meta,
        chapters,
    })
}

fn dir_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(pos) => &path[..=pos],
        None => "",
    }
}

fn strip_fragment(href: &str) -> &str {
    match href.find('#') {
        Some(pos) => &href[..pos],
        None => href,
    }
}

fn normalize_zip_key(path: &str) -> String {
    let s = path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/").to_lowercase()
}

fn sanitize_image_mime(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        "image/avif" => Some("image/avif"),
        _ => None,
    }
}

fn guess_image_mime(path: &str) -> Option<&'static str> {
    let l = path.to_lowercase();
    if l.ends_with(".jpg") || l.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if l.ends_with(".png") {
        Some("image/png")
    } else if l.ends_with(".webp") {
        Some("image/webp")
    } else if l.ends_with(".gif") {
        Some("image/gif")
    } else if l.ends_with(".avif") {
        Some("image/avif")
    } else {
        None
    }
}

const MAX_EPUB_TEXT_ENTRY_BYTES: usize = 12 * 1024 * 1024;

fn read_zip_bytes(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    zip_index: &HashMap<String, usize>,
    path: &str,
) -> Option<Vec<u8>> {
    read_zip_bytes_capped(archive, zip_index, path, MAX_EPUB_TEXT_ENTRY_BYTES)
}

fn read_zip_bytes_capped(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    zip_index: &HashMap<String, usize>,
    path: &str,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    let key = normalize_zip_key(strip_fragment(path));
    let &idx = zip_index
        .get(&key)
        .or_else(|| zip_index.get(&normalize_zip_key(&percent_decode(&key))))?;
    let file = archive.by_index(idx).ok()?;
    let cap = (file.size() as usize).min(max_bytes);
    let mut buf = Vec::with_capacity(cap);
    file.take(max_bytes as u64 + 1).read_to_end(&mut buf).ok()?;
    if buf.len() > max_bytes {
        return None;
    }
    Some(buf)
}

fn decode_text_smart(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return UTF_16LE.decode(&bytes[2..]).0.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return UTF_16BE.decode(&bytes[2..]).0.into_owned();
    }

    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]).to_lowercase();
    if let Some(pos) = head.find("encoding=").or_else(|| head.find("charset=")) {
        let rest = &head[pos..];
        if let Some(eq) = rest.find('=') {
            let after = rest[eq + 1..].trim_start_matches(['"', '\'', ' ']);
            let label = after
                .split(|c: char| c == '"' || c == '\'' || c == ';' || c == '>' || c == '?' || c.is_whitespace())
                .next()
                .unwrap_or("");
            if !label.is_empty() && label != "utf-8" && label != "utf8" {
                if let Some(enc) = Encoding::for_label(label.as_bytes()) {
                    return enc.decode(bytes).0.into_owned();
                }
            }
        }
    }

    String::from_utf8_lossy(bytes).into_owned()
}

fn read_zip_text(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    zip_index: &HashMap<String, usize>,
    path: &str,
) -> Option<String> {
    let bytes = read_zip_bytes(archive, zip_index, path)?;
    Some(decode_text_smart(&bytes))
}

fn extract_opf_path(container_xml: &str) -> Option<String> {
    let mut reader = Reader::from_str(container_xml);
    reader.trim_text(true);
    reader.check_end_names(false);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "rootfile" {
                    for attr in e.attributes().flatten() {
                        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
                        if k == "full-path" {
                            if let Ok(v) = attr.unescape_value() {
                                return Some(v.replace('\\', "/"));
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    None
}

type OpfResult = (
    BookMetadata,
    HashMap<String, (String, String)>,
    Vec<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

fn parse_opf(opf_xml: &str, filename: &str) -> OpfResult {
    let mut title = String::new();
    let mut author = String::new();
    let mut language = String::new();
    let mut cover_id: Option<String> = None;
    let mut nav_href: Option<String> = None;
    let mut ncx_href: Option<String> = None;
    let mut manifest: HashMap<String, (String, String)> = HashMap::new();
    let mut spine: Vec<String> = Vec::new();

    let mut reader = Reader::from_str(opf_xml);
    reader.trim_text(true);
    reader.check_end_names(false);
    let mut buf = Vec::new();
    let mut current_meta_tag = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "title" | "creator" | "language" => current_meta_tag = name,
                    "item" => parse_manifest_item(&e, &mut manifest, &mut cover_id, &mut nav_href, &mut ncx_href),
                    "itemref" => parse_spine_item(&e, &mut spine),
                    "meta" => parse_meta_cover(&e, &mut cover_id),
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                match name.as_str() {
                    "item" => parse_manifest_item(&e, &mut manifest, &mut cover_id, &mut nav_href, &mut ncx_href),
                    "itemref" => parse_spine_item(&e, &mut spine),
                    "meta" => parse_meta_cover(&e, &mut cover_id),
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                let raw = decode_xml_text(&e);
                let val = raw.trim();
                if !val.is_empty() {
                    match current_meta_tag.as_str() {
                        "title" if title.is_empty() => title = val.to_string(),
                        "creator" if author.is_empty() => author = val.to_string(),
                        "language" if language.is_empty() => language = val.to_string(),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(_)) => current_meta_tag.clear(),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    if title.is_empty() {
        title = filename_stem(filename);
    }

    let meta = BookMetadata {
        title,
        author,
        language,
        format: "EPUB".to_string(),
        cover_data_url: None,
    };
    (meta, manifest, spine, cover_id, nav_href, ncx_href)
}

fn parse_manifest_item(
    e: &quick_xml::events::BytesStart<'_>,
    manifest: &mut HashMap<String, (String, String)>,
    cover_id: &mut Option<String>,
    nav_href: &mut Option<String>,
    ncx_href: &mut Option<String>,
) {
    let mut id = String::new();
    let mut href = String::new();
    let mut mime = String::new();
    let mut props = String::new();
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        let v = attr
            .unescape_value()
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| String::from_utf8_lossy(&attr.value).into_owned());
        match k.as_str() {
            "id" => id = v,
            "href" => href = percent_decode(&v).replace('\\', "/"),
            "media-type" => mime = v.to_lowercase(),
            "properties" => props = v.to_lowercase(),
            _ => {}
        }
    }
    if !id.is_empty() && !href.is_empty() {
        if props.contains("cover-image") {
            *cover_id = Some(id.clone());
        }
        if props.split_whitespace().any(|p| p == "nav") && nav_href.is_none() {
            *nav_href = Some(href.clone());
        }
        if (mime == "application/x-dtbncx+xml" || href.to_lowercase().ends_with(".ncx")) && ncx_href.is_none() {
            *ncx_href = Some(href.clone());
        }
        manifest.insert(id, (href, mime));
    }
}

fn parse_spine_item(e: &quick_xml::events::BytesStart<'_>, spine: &mut Vec<String>) {
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        if k == "idref" {
            if let Ok(v) = attr.unescape_value() {
                spine.push(v.into_owned());
            }
        }
    }
}

fn parse_meta_cover(e: &quick_xml::events::BytesStart<'_>, cover_id: &mut Option<String>) {
    let mut name_attr = String::new();
    let mut content_attr = String::new();
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        let v = attr
            .unescape_value()
            .map(|s| s.into_owned())
            .unwrap_or_default();
        if k == "name" {
            name_attr = v.to_lowercase();
        } else if k == "content" {
            content_attr = v;
        }
    }
    if name_attr == "cover" && !content_attr.is_empty() && cover_id.is_none() {
        *cover_id = Some(content_attr);
    }
}

fn parse_ncx_toc(ncx_xml: &str, ncx_dir: &str, out: &mut HashMap<String, String>) {
    let mut reader = Reader::from_str(ncx_xml);
    reader.trim_text(true);
    reader.check_end_names(false);
    let mut buf = Vec::new();
    let mut in_text = false;
    let mut cur_label = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "text" {
                    in_text = true;
                    cur_label.clear();
                } else if name == "content" {
                    record_toc_attr(&e, "src", ncx_dir, &cur_label, out);
                }
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "content" {
                    record_toc_attr(&e, "src", ncx_dir, &cur_label, out);
                }
            }
            Ok(Event::Text(e)) => {
                if in_text {
                    cur_label.push_str(&decode_xml_text(&e));
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "text" {
                    in_text = false;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
}

fn parse_nav_toc(nav_xml: &str, nav_dir: &str, out: &mut HashMap<String, String>) {
    let mut reader = Reader::from_str(nav_xml);
    reader.trim_text(true);
    reader.check_end_names(false);
    let mut buf = Vec::new();
    let mut cur_href: Option<String> = None;
    let mut cur_label = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "a" {
                    cur_href = None;
                    cur_label.clear();
                    for attr in e.attributes().flatten() {
                        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
                        if k == "href" {
                            if let Ok(v) = attr.unescape_value() {
                                cur_href = Some(v.into_owned());
                            }
                        }
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if cur_href.is_some() {
                    cur_label.push_str(&decode_xml_text(&e));
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "a" {
                    if let Some(href) = cur_href.take() {
                        let label = cur_label.trim();
                        if !label.is_empty() {
                            let decoded = percent_decode(&href);
                            let clean = strip_fragment(&decoded);
                            let full = normalize_zip_key(&resolve_relative_path(nav_dir, clean));
                            out.entry(full).or_insert_with(|| label.to_string());
                        }
                    }
                    cur_label.clear();
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
}

fn record_toc_attr(
    e: &quick_xml::events::BytesStart<'_>,
    attr_name: &str,
    base_dir: &str,
    label: &str,
    out: &mut HashMap<String, String>,
) {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return;
    }
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        if k == attr_name {
            if let Ok(v) = attr.unescape_value() {
                let decoded = percent_decode(&v);
                let clean = strip_fragment(&decoded);
                let full = normalize_zip_key(&resolve_relative_path(base_dir, clean));
                out.entry(full).or_insert_with(|| trimmed.to_string());
            }
        }
    }
}

fn resolve_relative_path(base_dir: &str, rel: &str) -> String {
    let rel_clean = rel.replace('\\', "/");
    let combined = if base_dir.is_empty() || rel_clean.starts_with('/') {
        rel_clean.trim_start_matches('/').to_string()
    } else {
        format!("{}{}", base_dir, rel_clean)
    };
    let mut parts: Vec<&str> = Vec::new();
    for seg in combined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn decode_xml_text(e: &quick_xml::events::BytesText<'_>) -> String {
    if let Ok(cow) = e.unescape() {
        return cow.into_owned();
    }
    let raw = String::from_utf8_lossy(e.as_ref());
    raw.replace("&nbsp;", "\u{00A0}")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&laquo;", "«")
        .replace("&raquo;", "»")
        .replace("&hellip;", "…")
        .replace("&ldquo;", "“")
        .replace("&rdquo;", "”")
        .replace("&lsquo;", "‘")
        .replace("&rsquo;", "’")
        .replace("&copy;", "©")
        .replace("&shy;", "")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn extract_xhtml_body(
    xhtml: &str,
    chapter_dir: &str,
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    zip_index: &HashMap<String, usize>,
    image_mimes: &HashMap<String, String>,
    image_by_basename: &HashMap<String, (String, String)>,
    image_cache: &mut HashMap<String, String>,
) -> (String, String) {
    let has_body_tag = xhtml.to_lowercase().contains("<body");

    let mut reader = Reader::from_str(xhtml);
    reader.trim_text(false);
    reader.check_end_names(false);
    let mut buf = Vec::new();

    let mut in_body = !has_body_tag;
    let mut in_heading = false;
    let mut skip_tag: usize = 0;
    let mut title = String::new();
    let mut html = String::with_capacity(xhtml.len());

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "body" {
                    in_body = true;
                } else if in_body {
                    if matches!(name.as_str(), "script" | "style" | "head" | "title" | "defs" | "metadata" | "noscript" | "template" | "binary" | "font") {
                        skip_tag += 1;
                    } else if skip_tag == 0 {
                        if matches!(name.as_str(), "h1" | "h2" | "h3") && title.is_empty() {
                            in_heading = true;
                        }
                        if name == "br" {
                            html.push_str("<br/>");
                        } else if name == "hr" {
                            html.push_str("<hr/>");
                        } else if name == "img" || name == "image" {
                            emit_img(
                                &e,
                                chapter_dir,
                                archive,
                                zip_index,
                                image_mimes,
                                image_by_basename,
                                image_cache,
                                &mut html,
                            );
                        } else if is_allowed_html_tag(&name) {
                            html.push('<');
                            html.push_str(&name);
                            html.push('>');
                        }
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                if in_body && skip_tag == 0 {
                    let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                    if name == "br" {
                        html.push_str("<br/>");
                    } else if name == "hr" {
                        html.push_str("<hr/>");
                    } else if name == "img" || name == "image" {
                        emit_img(
                            &e,
                            chapter_dir,
                            archive,
                            zip_index,
                            image_mimes,
                            image_by_basename,
                            image_cache,
                            &mut html,
                        );
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.local_name().as_ref()).to_lowercase();
                if name == "body" {
                    in_body = false;
                } else if in_body {
                    if matches!(name.as_str(), "script" | "style" | "head" | "title" | "defs" | "metadata" | "noscript" | "template" | "binary" | "font") {
                        skip_tag = skip_tag.saturating_sub(1);
                    } else if skip_tag == 0 {
                        if matches!(name.as_str(), "h1" | "h2" | "h3") {
                            in_heading = false;
                        }
                        if is_allowed_html_tag(&name) {
                            html.push_str("</");
                            html.push_str(&name);
                            html.push('>');
                        }
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if in_body && skip_tag == 0 {
                    let t = decode_xml_text(&e);
                    if !is_gibberish_blob(&t) {
                        if in_heading && title.len() < 120 {
                            title.push_str(&t);
                        }
                        html.push_str(&escape_html(&t));
                    }
                }
            }
            Ok(Event::CData(e)) => {
                if in_body && skip_tag == 0 {
                    let t = String::from_utf8_lossy(e.as_ref());
                    if !is_gibberish_blob(&t) {
                        html.push_str(&escape_html(&t));
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    (title.trim().to_string(), html)
}

fn is_allowed_html_tag(name: &str) -> bool {
    matches!(
        name,
        "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
            | "blockquote" | "ul" | "ol" | "li" | "em" | "i" | "strong"
            | "b" | "span" | "a" | "sup" | "sub" | "section" | "article"
            | "table" | "tr" | "td" | "th" | "figure" | "figcaption" | "pre" | "code"
            | "small" | "u" | "s" | "del" | "cite" | "q"
    )
}

#[allow(clippy::too_many_arguments)]
fn emit_img(
    e: &quick_xml::events::BytesStart<'_>,
    chapter_dir: &str,
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    zip_index: &HashMap<String, usize>,
    image_mimes: &HashMap<String, String>,
    image_by_basename: &HashMap<String, (String, String)>,
    image_cache: &mut HashMap<String, String>,
    html: &mut String,
) {
    for attr in e.attributes().flatten() {
        let k = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_lowercase();
        if k == "src" || k == "href" {
            let v = attr
                .unescape_value()
                .map(|s| s.into_owned())
                .unwrap_or_else(|_| String::from_utf8_lossy(&attr.value).into_owned());
            let decoded = percent_decode(strip_fragment(&v));
            let resolved = normalize_zip_key(&resolve_relative_path(chapter_dir, &decoded));

            let target = if let Some(mime) = image_mimes.get(&resolved) {
                Some((resolved.clone(), mime.clone()))
            } else {
                resolved
                    .rsplit('/')
                    .next()
                    .and_then(|fname| image_by_basename.get(fname).cloned())
            };

            if let Some((path, mime)) = target {
                if !image_cache.contains_key(&path) {
                    if let Some(safe_mime) = sanitize_image_mime(&mime) {
                        if let Some(bytes) = read_zip_bytes_capped(archive, zip_index, &path, 1_500_000) {
                            let url = format!("data:{};base64,{}", safe_mime, STANDARD.encode(&bytes));
                            image_cache.insert(path.clone(), url);
                        }
                    }
                }
                if let Some(url) = image_cache.get(&path) {
                    html.push_str("<img class=\"book-img\" loading=\"lazy\" decoding=\"async\" src=\"");
                    html.push_str(url);
                    html.push_str("\" alt=\"\"/>");
                    return;
                }
            }
        }
    }
}

/// Counts only visible text bytes outside <...> tags so inline base64 <img> tags
/// never trigger false chapter splitting.
fn visible_text_len(html: &str) -> usize {
    let mut count = 0usize;
    let mut in_tag = false;
    for b in html.bytes() {
        if b == b'<' {
            in_tag = true;
        } else if b == b'>' {
            in_tag = false;
        } else if !in_tag {
            count += 1;
        }
    }
    count
}

/// Tag-safe HTML splitter: ONLY splits after complete </p> or </div> tags outside any <...>,
/// guaranteeing inline <img src="data:image/...;base64,..."/> tags are NEVER cut in half.
fn split_large_html(html: &str, max_text_bytes: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut text_in_chunk = 0usize;
    let mut in_tag = false;
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        if b == b'<' {
            in_tag = true;
        } else if b == b'>' {
            in_tag = false;
            if text_in_chunk >= max_text_bytes {
                let end_pos = i + 1;
                let ends_block = (end_pos >= 4 && html[..end_pos].ends_with("</p>"))
                    || (end_pos >= 6 && html[..end_pos].ends_with("</div>"));
                if ends_block {
                    let slice = html[start..end_pos].trim();
                    if !slice.is_empty() {
                        parts.push(slice.to_string());
                    }
                    start = end_pos;
                    text_in_chunk = 0;
                }
            }
        } else if !in_tag {
            text_in_chunk += 1;
        }
        i += 1;
    }

    if start < len {
        let tail = html[start..].trim();
        if !tail.is_empty() {
            parts.push(tail.to_string());
        }
    }

    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_image_mime_blocks_svg_and_injection() {
        assert_eq!(sanitize_image_mime("image/jpeg"), Some("image/jpeg"));
        assert_eq!(sanitize_image_mime("IMAGE/PNG "), Some("image/png"));
        assert_eq!(sanitize_image_mime("image/svg+xml"), None);
        assert_eq!(sanitize_image_mime("image/jpeg\" onerror=\"alert(1)"), None);
        assert_eq!(sanitize_image_mime("text/html"), None);
    }
}
