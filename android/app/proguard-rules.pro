# Keep MainActivity and its JavaScript bridge intact under R8 Full Mode (AGP 8.x)
-keepattributes *Annotation*,JavascriptInterface,InnerClasses,EnclosingMethod

-keep class com.luminareader.app.MainActivity { *; }
-keep class com.luminareader.app.MainActivity$AndroidBridge { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
