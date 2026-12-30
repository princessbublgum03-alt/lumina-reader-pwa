package com.luminareader.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.ActivityManager;
import android.content.ClipData;
import android.content.ComponentCallbacks2;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.media.AudioManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewFeature;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Ultra-lightweight offline Android WebView shell for Lumina Reader (Rust/WASM).
 * Hardened for the weakest Android e-readers (Android 6.0+ / 512MB-1GB RAM / E-Ink):
 *  - Native lazy Android TextToSpeech with STREAM_MUSIC & screen-off chapter progression.
 *  - Zero-copy streaming ACTION_VIEW book import via /__incoming__/<token> (zero Base64 RAM spike).
 *  - WebViewAssetLoader with explicit MIME, UTF-8 encoding & CORS headers + LOAD_NO_CACHE.
 *  - Disables Android Force-Dark theme mangling, E-Ink overscroll ghosting, geolocation & form DB.
 *  - Renderer OOM crash recovery (onRenderProcessGone) + RENDERER_PRIORITY_IMPORTANT.
 *  - ActivityManager low-RAM detection injected synchronously into User-Agent.
 *  - Native FLAG_KEEP_SCREEN_ON Wake Lock, dynamic status/nav bar sync, native SAF export,
 *    and smart physical Volume/Page button turning (yields Volume keys back when TTS is active).
 */
public class MainActivity extends Activity {

    private static final int FILE_CHOOSER_REQUEST_CODE = 4001;
    private static final int FILE_EXPORT_REQUEST_CODE = 4002;
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + ASSET_HOST + "/assets/www/index.html";
    private static final String INCOMING_PREFIX = "/__incoming__/";

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private String pendingExportContent;
    private volatile boolean readerViewActive = false;
    private volatile boolean ttsPlayingActive = false;

    private final Map<String, Uri> incomingBookUris = new HashMap<>();
    private String pendingColdStartToken = null;
    private String pendingColdStartName = null;

    // Lazy native Android TextToSpeech (zero startup RAM cost until user taps Read Aloud)
    private TextToSpeech nativeTts;
    private volatile boolean nativeTtsReady = false;
    private String queuedTtsText = null;
    private String queuedTtsLang = "ru-RU";
    private float queuedTtsRate = 1.0f;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Ensure hardware volume keys control Media/TTS audio stream instead of Ringer on Android 6-8
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        initWebView(savedInstanceState);
        handleIncomingIntent(getIntent(), false);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void initWebView(Bundle savedInstanceState) {
        final boolean isLowRam = detectLowRamDevice();
        final boolean isEink = detectEinkDevice();
        final boolean isColorEink = isEink && detectColorEinkDevice();
        final boolean isBigmeB6 = detectBigmeB6Device();

        webView = new WebView(this);
        // Pure #FFFFFF on E-Ink avoids cold-start grey dithering; disabling fading scrollbars prevents right-edge ghosting
        webView.setBackgroundColor(isEink ? Color.WHITE : Color.parseColor("#FBFBFD"));
        if (isEink) {
            webView.setVerticalScrollBarEnabled(false);
            webView.setHorizontalScrollBarEnabled(false);
            webView.setScrollbarFadingEnabled(false);
        }
        // Prevent status bar / cutout overlap on Android 10-15 edge-to-edge devices
        webView.setFitsSystemWindows(true);
        // Prevent E-Ink full-screen ghosting from Android overscroll stretch/glow
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        // Disable unused WebView subsystems (geolocation, form autofill DB, HTTP disk cache) to save RAM & eMMC I/O
        settings.setGeolocationEnabled(false);
        settings.setSaveFormData(false);
        settings.setNeedInitialFocus(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(false);
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true);
        }
        // Prevent Android 10-12 (FORCE_DARK) and Android 13+ (ALGORITHMIC_DARKENING) from inverting Kaleido/E-Ink themes
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false);
            }
        } catch (Throwable ignored) {
        }
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.FORCE_DARK)) {
                // Covers Android 10-12 Color E-Ink readers (Boox Note Air3 C, Tab Mini C, Bigme B751C, Meebook M6C, Hisense)
                @SuppressWarnings("deprecation")
                int forceDarkOff = WebSettingsCompat.FORCE_DARK_OFF;
                WebSettingsCompat.setForceDark(settings, forceDarkOff);
            }
        } catch (Throwable ignored) {
        }

        // Inject synchronous capability tokens into User-Agent so app.js detects APK, 1GB RAM & E-Ink immediately
        StringBuilder uaSuffix = new StringBuilder(" LuminaAPK/7.6");
        if (isLowRam) uaSuffix.append(" LowRAM");
        if (isEink) uaSuffix.append(" EInk");
        if (isColorEink) uaSuffix.append(" ColorEInk");
        if (isBigmeB6) uaSuffix.append(" BigmeB6");
        settings.setUserAgentString(settings.getUserAgentString() + uaSuffix);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                String path = url.getPath();

                // Zero-copy streaming endpoint for books opened via ACTION_VIEW from File Manager
                if (ASSET_HOST.equalsIgnoreCase(url.getHost()) && path != null && path.startsWith(INCOMING_PREFIX)) {
                    String token = path.substring(INCOMING_PREFIX.length());
                    Uri bookUri;
                    synchronized (incomingBookUris) {
                        bookUri = incomingBookUris.remove(token);
                    }
                    if (bookUri != null) {
                        try {
                            InputStream is = getContentResolver().openInputStream(bookUri);
                            if (is != null) {
                                WebResourceResponse streamResp = new WebResourceResponse("application/octet-stream", null, is);
                                Map<String, String> headers = new HashMap<>();
                                headers.put("Access-Control-Allow-Origin", "https://" + ASSET_HOST);
                                headers.put("Cache-Control", "no-store");
                                streamResp.setResponseHeaders(headers);
                                return streamResp;
                            }
                        } catch (Exception ignored) {
                        }
                    }
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
                }

                WebResourceResponse resp = assetLoader.shouldInterceptRequest(url);
                if (resp != null) {
                    String mime = resolveMimeType(path);
                    if (mime != null) {
                        resp.setMimeType(mime);
                        // Explicit UTF-8 encoding prevents Cyrillic mojibake on Android 6.0-7.1 WebViews
                        if (isTextMime(mime)) {
                            resp.setEncoding("utf-8");
                        }
                    }
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Access-Control-Allow-Origin", "https://" + ASSET_HOST);
                    headers.put("X-Content-Type-Options", "nosniff");
                    resp.setResponseHeaders(headers);
                }
                return resp;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (ASSET_HOST.equalsIgnoreCase(uri.getHost())) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // Prevent fatal crash if Android Low Memory Killer kills the WebView renderer on 512MB/1GB devices
                destroyWebViewSafe();
                Toast.makeText(MainActivity.this, "Восстановление читалки после нехватки памяти…", Toast.LENGTH_SHORT).show();
                initWebView(null);
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView webView,
                    ValueCallback<Uri[]> callback,
                    FileChooserParams fileChooserParams
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                    filePathCallback = null;
                }
                filePathCallback = callback;

                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);

                try {
                    startActivityForResult(
                            Intent.createChooser(intent, "Выберите книги или бэкап"),
                            FILE_CHOOSER_REQUEST_CODE
                    );
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    private void speakNativeChunk(final String text, final String lang, final float rate) {
        if (nativeTts == null) {
            queuedTtsText = text;
            queuedTtsLang = lang;
            queuedTtsRate = rate;
            nativeTts = new TextToSpeech(getApplicationContext(), status -> runOnUiThread(() -> {
                if (status == TextToSpeech.SUCCESS && nativeTts != null) {
                    nativeTtsReady = true;
                    nativeTts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                        @Override
                        public void onStart(String utteranceId) {}

                        @Override
                        public void onDone(String utteranceId) {
                            runOnUiThread(() -> {
                                if (webView != null) {
                                    webView.evaluateJavascript("window.__luminaNativeTtsDone && window.__luminaNativeTtsDone();", null);
                                }
                            });
                        }

                        @Override
                        public void onError(String utteranceId) {
                            runOnUiThread(() -> {
                                if (webView != null) {
                                    webView.evaluateJavascript("window.__luminaNativeTtsError && window.__luminaNativeTtsError();", null);
                                }
                            });
                        }
                    });
                    String pending = queuedTtsText;
                    queuedTtsText = null;
                    if (pending != null) {
                        speakNativeChunk(pending, queuedTtsLang, queuedTtsRate);
                    }
                } else {
                    nativeTtsReady = false;
                    queuedTtsText = null;
                    if (webView != null) {
                        webView.evaluateJavascript("window.__luminaNativeTtsError && window.__luminaNativeTtsError();", null);
                    }
                }
            }));
            return;
        }
        if (!nativeTtsReady) {
            queuedTtsText = text;
            queuedTtsLang = lang;
            queuedTtsRate = rate;
            return;
        }
        try {
            Locale loc = (lang != null && !lang.isEmpty()) ? Locale.forLanguageTag(lang) : new Locale("ru", "RU");
            nativeTts.setLanguage(loc);
            nativeTts.setSpeechRate(Math.max(0.5f, Math.min(2.5f, rate)));
            nativeTts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "lumina_" + System.nanoTime());
        } catch (Exception e) {
            if (webView != null) {
                webView.evaluateJavascript("window.__luminaNativeTtsError && window.__luminaNativeTtsError();", null);
            }
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent, true);
    }

    private void handleIncomingIntent(Intent intent, boolean notifyImmediately) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri uri = intent.getData();
        if (uri == null) return;

        String filename = queryDisplayName(uri, intent.getType());
        String token = UUID.randomUUID().toString();
        synchronized (incomingBookUris) {
            incomingBookUris.put(token, uri);
        }

        if (notifyImmediately && webView != null) {
            String jsCall = "window.__luminaOpenIncomingBook && window.__luminaOpenIncomingBook("
                    + JSONObject.quote(token) + ", " + JSONObject.quote(filename) + ");";
            webView.evaluateJavascript(jsCall, null);
        } else {
            pendingColdStartToken = token;
            pendingColdStartName = filename;
        }
    }

    private String queryDisplayName(Uri uri, String intentMime) {
        String name = null;
        if ("content".equalsIgnoreCase(uri.getScheme())) {
            try (Cursor cursor = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (idx >= 0) name = cursor.getString(idx);
                }
            } catch (Exception ignored) {
            }
        }
        if (name == null || name.trim().isEmpty()) {
            name = uri.getLastPathSegment();
        }
        if (name == null || name.trim().isEmpty()) {
            name = "book";
        }
        if (!name.contains(".")) {
            String mime = intentMime != null ? intentMime.toLowerCase(Locale.ROOT) : "";
            if (mime.contains("epub")) name += ".epub";
            else if (mime.contains("pdf")) name += ".pdf";
            else if (mime.contains("fictionbook") || mime.contains("fb2")) name += ".fb2";
            else if (mime.contains("mobipocket")) name += ".mobi";
            else if (mime.contains("wordprocessingml")) name += ".docx";
            else if (mime.contains("text/plain")) name += ".txt";
            else name += ".epub";
        }
        return name;
    }

    private final class AndroidBridge {
        @JavascriptInterface
        public void saveTextFile(final String filename, final String mimeType, final String content) {
            if (content == null) return;
            runOnUiThread(() -> {
                pendingExportContent = content;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType((mimeType != null && !mimeType.isEmpty()) ? mimeType : "text/plain");
                intent.putExtra(Intent.EXTRA_TITLE, (filename != null && !filename.isEmpty()) ? filename : "lumina-export.txt");
                try {
                    startActivityForResult(intent, FILE_EXPORT_REQUEST_CODE);
                } catch (Exception e) {
                    pendingExportContent = null;
                    Toast.makeText(MainActivity.this, "Не удалось открыть сохранение файла", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void setKeepScreenOn(final boolean keepOn) {
            runOnUiThread(() -> {
                Window w = getWindow();
                if (w == null) return;
                if (keepOn) w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else w.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void setSystemBars(final String bgHex, final boolean isDark) {
            runOnUiThread(() -> {
                try {
                    int color = Color.parseColor(bgHex);
                    Window w = getWindow();
                    if (w != null) {
                        w.setStatusBarColor(color);
                        w.setNavigationBarColor(color);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                            WindowInsetsController ctrl = w.getInsetsController();
                            if (ctrl != null) {
                                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                                ctrl.setSystemBarsAppearance(isDark ? 0 : mask, mask);
                            }
                        } else {
                            View decor = w.getDecorView();
                            int flags = decor.getSystemUiVisibility();
                            if (isDark) {
                                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                    flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                                }
                            } else {
                                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                                }
                            }
                            decor.setSystemUiVisibility(flags);
                        }
                    }
                    if (webView != null) webView.setBackgroundColor(color);
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public int getBatteryLevel() {
            try {
                BatteryManager bm = (BatteryManager) getSystemService(Context.BATTERY_SERVICE);
                if (bm != null) {
                    int pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
                    if (pct >= 0 && pct <= 100) return pct;
                }
            } catch (Exception ignored) {
            }
            return -1;
        }

        @JavascriptInterface
        public void setImmersiveMode(final boolean immersive) {
            runOnUiThread(() -> {
                Window w = getWindow();
                if (w == null) return;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowInsetsController ctrl = w.getInsetsController();
                    if (ctrl != null) {
                        if (immersive) {
                            ctrl.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                            ctrl.hide(WindowInsets.Type.statusBars());
                        } else {
                            ctrl.show(WindowInsets.Type.statusBars());
                        }
                    }
                } else {
                    View decor = w.getDecorView();
                    int flags = decor.getSystemUiVisibility();
                    if (immersive) {
                        flags |= View.SYSTEM_UI_FLAG_FULLSCREEN;
                    } else {
                        flags &= ~View.SYSTEM_UI_FLAG_FULLSCREEN;
                    }
                    decor.setSystemUiVisibility(flags);
                }
            });
        }

        @JavascriptInterface
        public void setReaderState(final boolean inReader, final boolean ttsActive) {
            readerViewActive = inReader;
            ttsPlayingActive = ttsActive;
        }

        @JavascriptInterface
        public void ttsSpeak(final String text, final String lang, final float rate) {
            if (text == null || text.trim().isEmpty()) return;
            runOnUiThread(() -> speakNativeChunk(text, lang, rate));
        }

        @JavascriptInterface
        public void ttsStop() {
            runOnUiThread(() -> {
                queuedTtsText = null;
                if (nativeTts != null) {
                    try {
                        nativeTts.stop();
                    } catch (Exception ignored) {
                    }
                }
            });
        }

        @JavascriptInterface
        public boolean triggerEinkFullRefresh() {
            // Try native Onyx Boox EPD GC16 full refresh via safe reflection (zero SDK dependency)
            if (webView == null) return false;
            try {
                Class<?> epdClass = Class.forName("com.onyx.android.sdk.api.device.epd.EpdController");
                Class<?> modeClass = Class.forName("com.onyx.android.sdk.api.device.epd.UpdateMode");
                Object resolvedMode = null;
                for (String modeName : new String[]{"GC", "GC16", "FULL"}) {
                    try {
                        resolvedMode = Enum.valueOf((Class<Enum>) modeClass, modeName);
                        break;
                    } catch (IllegalArgumentException ignored) {
                    }
                }
                if (resolvedMode == null) return false;
                final Object gcMode = resolvedMode;
                // Prefer full-panel repaintEveryThing on Boox OS 3.5+/4.0 Kaleido 3 devices (clears status bar & CFA ghosting)
                java.lang.reflect.Method fullRepaint = null;
                try {
                    fullRepaint = epdClass.getMethod("repaintEveryThing", modeClass);
                } catch (NoSuchMethodException ignored) {
                }
                final java.lang.reflect.Method repaintMethod = fullRepaint;
                final java.lang.reflect.Method invMethod = (repaintMethod == null)
                        ? epdClass.getMethod("invalidate", View.class, modeClass)
                        : null;
                runOnUiThread(() -> {
                    try {
                        if (repaintMethod != null) {
                            repaintMethod.invoke(null, gcMode);
                        } else if (webView != null && invMethod != null) {
                            invMethod.invoke(null, webView, gcMode);
                        }
                    } catch (Throwable ignored) {
                    }
                });
                return true;
            } catch (Throwable ignored) {
                return false;
            }
        }

        @JavascriptInterface
        public void updateScreensaverCover(final String base64Jpeg, final boolean showToast) {
            if (base64Jpeg == null || base64Jpeg.isEmpty()) return;
            new Thread(() -> {
                boolean ok = writeScreensaverCoverAtomically(base64Jpeg);
                if (showToast) {
                    runOnUiThread(() -> Toast.makeText(
                            MainActivity.this,
                            ok ? "Обложка обновлена: Pictures/Lumina/lumina_cover.jpg"
                               : "Не удалось сохранить обложку для заставки",
                            Toast.LENGTH_LONG
                    ).show());
                }
            }, "LuminaCoverSync").start();
        }

        @JavascriptInterface
        public String consumePendingBook() {
            String token = pendingColdStartToken;
            String name = pendingColdStartName;
            pendingColdStartToken = null;
            pendingColdStartName = null;
            if (token == null) return "";
            try {
                JSONObject obj = new JSONObject();
                obj.put("token", token);
                obj.put("filename", name != null ? name : "book.epub");
                return obj.toString();
            } catch (Exception e) {
                return "";
            }
        }
    }

    private boolean detectEinkDevice() {
        String sig = (Build.MANUFACTURER + " " + Build.BRAND + " " + Build.MODEL + " " + Build.DEVICE + " " + Build.HARDWARE)
                .toLowerCase(Locale.ROOT);
        String[] einkMarkers = new String[]{
                "onyx", "boox", "boyue", "meebook", "likebook", "bigme",
                "hisense", "moaan", "inkpalm", "tolino", "pocketbook",
                "hanvon", "hyread", "ireader", "dasung", "supernote",
                "ratta", "bookeen", "icarus", "tagus", "jdread", "guoyue",
                "eink", "e-ink", "epd"
        };
        for (String m : einkMarkers) {
            if (sig.contains(m)) return true;
        }
        return false;
    }

    private boolean detectBigmeB6Device() {
        String sig = (Build.MANUFACTURER + " " + Build.BRAND + " " + Build.MODEL + " " + Build.DEVICE)
                .toLowerCase(Locale.ROOT);
        return sig.contains("bigme") && (sig.contains("b6") || sig.contains("b6c") || sig.contains("b6w"));
    }

    private boolean detectColorEinkDevice() {
        String sig = (Build.MANUFACTURER + " " + Build.BRAND + " " + Build.MODEL + " " + Build.DEVICE)
                .toLowerCase(Locale.ROOT);
        // Explicitly exclude Black & White variants (e.g. Bigme B6 B&W, Bigme B6 Pro B&W, B6W)
        if (sig.contains("b&w") || sig.contains("black and white") || sig.contains("b6w")
                || sig.contains("b6_bw") || sig.contains("b6 bw") || sig.contains("pro bw")) {
            return false;
        }
        String[] colorMarkers = new String[]{
                "color", "kaleido", "gallery3", "gallery 3",
                // Bigme B6 Color / B6C / B6 Pro Color & other Bigme Color models
                "b6c", "b6_c", "b6 color", "b6_color", "b6 pro color",
                "b751c", "b1051c", "s6 color", "inknote", "hibreak color", "galy",
                // Onyx Boox Color models
                "tab mini c", "tab ultra c", "tab x c", "air3c", "air 3 c", "air4c", "air 4 c",
                "nova air c", "nova3c", "leaf3c", "leaf 3c", "note x3c", "t10c", "go color", "poke5c",
                // Meebook / Hisense / Readmoo / HyRead / iReader / Hanvon Color
                "m6c", "m7c", "m8c", "a5c", "a5 pro cc", "a7cc",
                "mooink c", "gaze color", "smart5c", "ocean3c", "color7"
        };
        for (String m : colorMarkers) {
            if (sig.contains(m)) return true;
        }
        return false;
    }

    private boolean detectLowRamDevice() {
        try {
            ActivityManager am = (ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
            if (am == null) return false;
            if (am.isLowRamDevice()) return true;
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            // Treat <= 2 GB total RAM as low-RAM e-reader / budget Android device
            return mi.totalMem > 0 && mi.totalMem <= 2_147_483_648L;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean writeScreensaverCoverAtomically(String base64Jpeg) {
        try {
            byte[] jpegBytes = Base64.decode(base64Jpeg, Base64.DEFAULT);
            if (jpegBytes == null || jpegBytes.length < 128) return false;

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContentResolver();
                Uri collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                Uri existingUri = null;
                String selection = MediaStore.Images.Media.DISPLAY_NAME + "=? AND "
                        + MediaStore.Images.Media.RELATIVE_PATH + " LIKE ?";
                String[] selectionArgs = new String[]{"lumina_cover.jpg", "Pictures/Lumina%"};
                try (Cursor c = resolver.query(collection, new String[]{MediaStore.Images.Media._ID}, selection, selectionArgs, null)) {
                    if (c != null && c.moveToFirst()) {
                        long id = c.getLong(0);
                        existingUri = ContentUris.withAppendedId(collection, id);
                    }
                } catch (Exception ignored) {
                }

                Uri targetUri = existingUri;
                if (targetUri == null) {
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.Images.Media.DISPLAY_NAME, "lumina_cover.jpg");
                    cv.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                    cv.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Lumina");
                    cv.put(MediaStore.Images.Media.IS_PENDING, 1);
                    targetUri = resolver.insert(collection, cv);
                } else {
                    ContentValues pending = new ContentValues();
                    pending.put(MediaStore.Images.Media.IS_PENDING, 1);
                    resolver.update(targetUri, pending, null, null);
                }
                if (targetUri == null) return false;

                try (OutputStream os = resolver.openOutputStream(targetUri, "wt")) {
                    if (os == null) return false;
                    os.write(jpegBytes);
                    os.flush();
                }

                ContentValues done = new ContentValues();
                done.put(MediaStore.Images.Media.IS_PENDING, 0);
                done.put(MediaStore.Images.Media.DATE_MODIFIED, System.currentTimeMillis() / 1000L);
                resolver.update(targetUri, done, null, null);
                resolver.notifyChange(targetUri, null);
                return true;
            } else {
                File dir = getExternalFilesDir(Environment.DIRECTORY_PICTURES);
                if (dir == null) return false;
                if (!dir.exists()) dir.mkdirs();
                File tmp = new File(dir, "lumina_cover.tmp");
                File out = new File(dir, "lumina_cover.jpg");
                try (FileOutputStream fos = new FileOutputStream(tmp)) {
                    fos.write(jpegBytes);
                    fos.flush();
                }
                if (out.exists()) out.delete();
                if (!tmp.renameTo(out)) return false;
                MediaScannerConnection.scanFile(this, new String[]{out.getAbsolutePath()}, new String[]{"image/jpeg"}, null);
                return true;
            }
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isTextMime(String mime) {
        return "application/javascript".equals(mime)
                || "text/css".equals(mime)
                || "text/html".equals(mime)
                || "application/json".equals(mime)
                || "image/svg+xml".equals(mime);
    }

    private static String resolveMimeType(String path) {
        if (path == null) return null;
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".wasm")) return "application/wasm";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        return null;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQUEST_CODE && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                ClipData clipData = data.getClipData();
                if (clipData != null && clipData.getItemCount() > 0) {
                    results = new Uri[clipData.getItemCount()];
                    for (int i = 0; i < clipData.getItemCount(); i++) {
                        results[i] = clipData.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }

        if (requestCode == FILE_EXPORT_REQUEST_CODE) {
            String payload = pendingExportContent;
            pendingExportContent = null;
            if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null && payload != null) {
                try (OutputStream os = getContentResolver().openOutputStream(data.getData())) {
                    if (os != null) {
                        os.write(payload.getBytes(StandardCharsets.UTF_8));
                        os.flush();
                        Toast.makeText(this, "Файл сохранён", Toast.LENGTH_SHORT).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(this, "Ошибка сохранения файла", Toast.LENGTH_SHORT).show();
                }
            }
        }
    }

    private boolean isHandledPageKey(int keyCode) {
        if (keyCode == KeyEvent.KEYCODE_PAGE_DOWN || keyCode == KeyEvent.KEYCODE_PAGE_UP) return true;
        return !ttsPlayingActive && (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN || keyCode == KeyEvent.KEYCODE_VOLUME_UP);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        // Hardware page-turn & volume buttons on Android e-readers (Onyx Boox, InkPalm, Hisense, Boyue, PocketBook)
        if (webView != null && readerViewActive && isHandledPageKey(keyCode)) {
            // Guard against key-repeat bursts that cause E-Ink double-skipping & flicker
            if (event.getRepeatCount() == 0) {
                boolean isNext = (keyCode == KeyEvent.KEYCODE_PAGE_DOWN || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN);
                webView.evaluateJavascript(
                        "window.__luminaHardwareKey && window.__luminaHardwareKey('" + (isNext ? "next" : "prev") + "');",
                        null
                );
            }
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        // Consume matching key-up events so OEM ROMs (Boox/Boyue/Hisense) don't play volume beep or show volume HUD
        if (webView != null && readerViewActive && isHandledPageKey(keyCode)) {
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
                "(function(){ return window.__luminaHandleBack ? window.__luminaHandleBack() : false; })();",
                value -> {
                    if (!"true".equals(value)) {
                        runOnUiThread(MainActivity.super::onBackPressed);
                    }
                }
        );
    }

    @Override
    protected void onPause() {
        // Keep WebView JS callbacks active only if user locked the screen while listening to TTS;
        // otherwise pause timers too so Bigme B6's 2100mAh battery has zero standby CPU drain.
        if (webView != null && !ttsPlayingActive) {
            webView.onPause();
            webView.pauseTimers();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.resumeTimers();
            webView.onResume();
        }
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW && webView != null) {
            webView.evaluateJavascript("window.__luminaLowMemory && window.__luminaLowMemory();", null);
            if (level >= ComponentCallbacks2.TRIM_MEMORY_MODERATE) {
                webView.clearCache(false);
            }
        }
    }

    @Override
    public void onLowMemory() {
        super.onLowMemory();
        if (webView != null) {
            webView.evaluateJavascript("window.__luminaLowMemory && window.__luminaLowMemory();", null);
            webView.clearCache(false);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    private void destroyWebViewSafe() {
        if (webView != null) {
            if (webView.getParent() instanceof ViewGroup) {
                ((ViewGroup) webView.getParent()).removeView(webView);
            }
            webView.removeJavascriptInterface("AndroidBridge");
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
    }

    @Override
    protected void onDestroy() {
        if (nativeTts != null) {
            try {
                nativeTts.stop();
                nativeTts.shutdown();
            } catch (Exception ignored) {
            }
            nativeTts = null;
            nativeTtsReady = false;
        }
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        pendingExportContent = null;
        synchronized (incomingBookUris) {
            incomingBookUris.clear();
        }
        destroyWebViewSafe();
        super.onDestroy();
    }
}
