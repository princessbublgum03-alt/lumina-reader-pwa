<div align="right">

**English | [Русский](README.ru.md)**

</div>

<div align="center">

# <a href="https://princessbublgum03-alt.github.io/lumina-reader-pwa/">Lumina Reader</a>

<p>
  <strong>Read at your own pace. Keep your attention on what matters.</strong>
</p>

<p>
  <a href="https://princessbublgum03-alt.github.io/lumina-reader-pwa/"><strong>Open the reader</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/princessbublgum03-alt/lumina-reader-pwa">Source code</a>
</p>

<p>
  <strong><span style="color:#7C6EE6">RUST + WEBASSEMBLY</span></strong>
  &nbsp; / &nbsp;
  <strong><span style="color:#299D83">OFFLINE-FIRST PWA</span></strong>
  &nbsp; / &nbsp;
  <strong><span style="color:#D18A42">FOCUS-ORIENTED READING</span></strong>
</p>

<p>
  <img src="https://img.shields.io/badge/version-7.5.0-7C6EE6?style=flat-square" alt="Version 7.5.0">
  <img src="https://img.shields.io/badge/Rust-WebAssembly-D18A42?style=flat-square" alt="Rust WebAssembly">
  <img src="https://img.shields.io/badge/PWA-offline--first-299D83?style=flat-square" alt="Offline-first PWA">
</p>

</div>

---

**Lumina Reader** is a responsive, offline-first e-book reader built with **Rust + WebAssembly** for iOS Safari, Firefox, and Chrome. It is designed to make focused reading more comfortable through flexible typography, focus tools, and personal note-taking.

Supported formats: **EPUB 2/3, FB2, PDF, DOCX, and MOBI**.

## Features

### Reading and focus

- **One-click focus presets.** Ready-to-use reading modes: Complex Text, Turbo Flow, Night Calm, and Classic.
- **Customizable typography.** Locally bundled fonts with Cyrillic support, adjustable text size, and word spacing.
- **Bionic Reading.** Emphasizes the beginnings of words to support a steady visual reading rhythm.
- **BeeLine Reader.** Uses color gradients to help guide the eyes across lines.
- **Semantic anchors.** Highlights logical connectors, numbers, and dates to make the structure of dense text easier to scan.
- **Dialogue highlighting and paragraph chunking.** Additional visual structure for book content.

### Reading tools

- **Reading Tunnel.** Move through text paragraph by paragraph, with keyboard controls and a progress indicator.
- **In-book search.** Search across chapters and view matching passages in context.
- **Audio and reading pace controls.** Tools for listening to text and adjusting how it is presented.
- **Reading progress.** Return to a book and continue from your saved position.
- **Book library.** Keep imported books organized and easy to access.

### Notes and learning

- **Mini-Obsidian-style notes.** Connect notes using `[[wiki-links]]` and organize them with `#tags`.
- **Review cards.** Supports Question :: Answer and cloze syntax `{{...}}`.
- **SM-2 spaced repetition.** Review cards help you revisit important concepts.
- **Saved quotes and ideas.** Keep meaningful passages for later.

## Project versions

### v4.0.0 — ADHD Deep Focus

- Focus presets for different reading scenarios.
- A collection of offline fonts, including IBM Plex Sans, Atkinson Hyperlegible, Lexend, PT Sans, and Rubik.
- Semantic anchors powered by Rust/WASM.
- Reading Tunnel with keyboard navigation.
- Reading checkpoints and chapter notes.
- In-book term search.
- Offline text-to-speech, Web Worker search, and resource pre-caching.

### v5.0.0 — Sensory Immersion & Magnetic Flow

- Magnetic Trance preset with dark visuals, cinematic effects, and ambient sound.
- Vertical swipe-based reading feed.
- Save quotes from cards to book notes.
- Intrigue mode gradually reveals upcoming paragraphs.
- Reading pace indicator.
- Quick reactions to selected text and a return-to-reading card.

### v6.0.0 — Dopamine Flow & Zeigarnik Engine

- Book cards with a teaser to help you resume reading.
- Personal feed of saved quotes and ideas.
- Audio playback with highlighting of the sentence being read.
- Sentence-by-sentence presentation mode.
- Color cues for the mood and type of passage.
- Pace indicator compared with a previous session.

### v6.5.0 — Binary Transfer & Engine Tuning

- Updated Rust/WASM engine and binary book-data transfer between the Worker and the interface.
- Chapter search with index caching.
- Note analysis and extraction of wiki-links, tags, and review cards.
- Optimized chapter storage with GZIP compression in IndexedDB.
- Offline caching of the interface, assets, and fonts through the Service Worker.

### v7.5.0 — Smart Focus Typography & Small-Screen Polish (Current)

- **Enhanced Bionic Reading:** Proper `.br-tail` wrapping for dimmed tails and skipped words, unbolded single-letter prepositions, heading/SVG exclusions, combining stress-mark handling, plus instant **Tail Contrast** and **Word Air** controls.
- **Upgraded BeeLine Reader:** Dynamic mid-line base color from the active theme's `--text`, **Color Intensity** presets (`Soft` / `Balanced` / `Vivid`), deterministic cross-paragraph line parity, and adaptive visual-line grouping shared with the Swipe Feed.
- **Smart Focus Typography (Anti-Wall-of-Text):** Quiet de-emphasis of 205 high-frequency Russian/English function words, subtle `600`-weight sentence-start anchors, narrow `50ch` focus column, and a one-click **Quiet Focus** preset.
- **Typography & Cyrillic Fonts:** Fixed `unicode-range` subsets across all `@font-face` rules, enabled `optimizeLegibility` with kerning/ligatures, bundled true `500`/`600` weights plus **Golos Text** and **Onest** (18 fonts total), normalized book `lang` codes for `hyphens: auto`, hanging dashes in dialogues, and a Rust/WASM Russian micro-typographer.
- **4–5" Mobile Responsiveness:** Overflow-free reader topbar and library header on `320–400px` screens, scrollable selection popover and segmented controls, adaptive `line-height` and `<= 68ch` desktop measure, single-column presets and 2×2 flashcard rating grid on extra-small phones.

## Technology

| Layer | Technologies |
| --- | --- |
| Core engine | Rust, WebAssembly, wasm-bindgen |
| Interface | HTML, CSS, JavaScript |
| Background processing | Web Worker |
| Local storage | IndexedDB, GZIP |
| Offline support | PWA, Service Worker, Cache API |
| PDF | PDF.js |
| Deployment | GitHub Pages, GitHub Actions |

## Getting started

### Open the app

Visit:

<div align="center">

<a href="https://princessbublgum03-alt.github.io/lumina-reader-pwa/"><strong>Open Lumina Reader →</strong></a>

</div>

To install it on a device, open the app in your browser and add it to your Home Screen. Offline availability depends on whether the required assets and books have been cached on the device.

### Build locally

You will need Rust, the `wasm32-unknown-unknown` target, `wasm-pack`, and Binaryen (`wasm-opt`).

```bash
wasm-pack build --target web --release --no-opt --out-dir dist/pkg
```

The full build and deployment process is configured in `.github/workflows/deploy.yml` and runs through GitHub Actions.

### Deploy to GitHub Pages

1. Open **Settings → Pages** in the repository.
2. Under **Build and deployment**, select **GitHub Actions**.
3. Run the workflow manually or push changes to the `main` branch.
4. After a successful build, the app will be published on GitHub Pages.

---

<div align="center">

<strong><span style="color:#7C6EE6">Read with focus.</span> <span style="color:#299D83">Keep your thoughts.</span> <span style="color:#D18A42">Return to what matters.</span></strong>

<sub>Lumina Reader · Rust/WASM · PWA</sub>

</div>
