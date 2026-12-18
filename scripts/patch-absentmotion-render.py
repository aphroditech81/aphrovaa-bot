#!/usr/bin/env python3
"""Inject a headless MP4 batch-render command into the checked-out AbsentMotion CLI."""
from pathlib import Path
main = Path("AbsentMotion/pc/src/main/kotlin/app/absentmotion/pc/Main.kt")
source = main.read_text(encoding="utf-8")
needle = '        "--render" -> {\n'
if '"--render-video" -> {' in source:
    print("Headless MP4 command already present")
    raise SystemExit(0)
if needle not in source:
    raise SystemExit("Could not find the AbsentMotion --render CLI insertion point")
branch = r'''        "--render-video" -> {
            require(args.size >= 3) { "Usage: --render-video input.xml output.mp4" }
            val source = File(args[1]).canonicalFile
            val output = File(args[2]).canonicalFile
            require(source.isFile) { "Preset XML not found: $source" }
            require(source.length() <= 20L * 1024 * 1024) { "Preset XML exceeds 20 MB" }
            val scene = Scene.parse(source.readText())
            require(scene.totalTime > 0) { "Preset has no positive totalTime" }
            require(scene.fps in 1..60) { "Preset FPS must be between 1 and 60" }
            val frameCount = scene.lastFrame + 1
            require(frameCount in 1..18000) { "Preset duration is too long for this render job" }
            output.parentFile?.mkdirs()
            val frames = kotlin.io.path.createTempDirectory("aphrovaa-frames-").toFile()
            try {
                val scale = minOf(1.0, 1920.0 / maxOf(scene.width, scene.height))
                val width = ((scene.width * scale).roundToInt() / 2) * 2
                val height = ((scene.height * scale).roundToInt() / 2) * 2
                DesktopEngine(DesktopPlatform.assets(), System.getProperty("am.repo")?.let(::File)).use { engine ->
                    engine.setScene(scene, source.parentFile)
                    println("APHROVAA_SCENE_DIAG: fromAlight=${scene.fromAlight} sourceRootAlightImport=${scene.node["alightImport"]} amver=${scene.node["amver"]} layers=${scene.layers.size} media=${scene.media.size}")
                    scene.layers.filter { it.node["fillType"] == "media" }.forEach { layer ->
                        println("APHROVAA_LAYER_MEDIA: id=${layer.id} label=${layer.node["label"]} image=${layer.node["fillImage"]} video=${layer.node["fillVideo"]}")
                    }
                    source.parentFile.listFiles()?.filter { it.name.startsWith("input-photo-") }?.forEach { file ->
                        val picture = ImageIO.read(file)
                        if (picture != null) {
                            var colored = 0
                            var nonBlack = 0
                            val pixels = picture.getRGB(0, 0, picture.width, picture.height, null, 0, picture.width)
                            for (pixel in pixels) {
                                val red = (pixel ushr 16) and 255
                                val green = (pixel ushr 8) and 255
                                val blue = pixel and 255
                                if (maxOf(red, green, blue) - minOf(red, green, blue) > 12) colored++
                                if ((pixel and 0x00ffffff) != 0) nonBlack++
                            }
                            println("APHROVAA_SOURCE_IMAGE: ${file.name} ${picture.width}x${picture.height} colored=$colored nonBlack=$nonBlack total=${pixels.size}")
                        } else println("APHROVAA_SOURCE_IMAGE_DECODE_FAILED: ${file.name}")
                    }
                    for (frame in 0 until frameCount) {
                        val image = engine.render(scene.frameTime(frame), width.coerceAtLeast(2), height.coerceAtLeast(2))
                        val file = frames.resolve("frame-%06d.png".format(frame))
                        check(ImageIO.write(image, "png", file)) { "Could not write frame $frame" }
                        if (frame == 0 || frame == frameCount / 4 || frame == frameCount / 2 || frame == frameCount * 3 / 4 || frame == frameCount - 1) {
                            val pixels = (image.raster.dataBuffer as java.awt.image.DataBufferInt).data
                            var opaque = 0
                            var nonBlack = 0
                            var colored = 0
                            for (pixel in pixels) {
                                if ((pixel ushr 24) > 8) opaque++
                                if ((pixel and 0x00ffffff) != 0) nonBlack++
                                val red = (pixel ushr 16) and 255
                                val green = (pixel ushr 8) and 255
                                val blue = pixel and 255
                                if (maxOf(red, green, blue) - minOf(red, green, blue) > 12) colored++
                            }
                            println("APHROVAA_PIXEL_STATS: frame=$frame opaque=$opaque nonBlack=$nonBlack colored=$colored total=${pixels.size} center=0x%08x".format(pixels[pixels.size / 2]))
                        }
                        if (frame % 30 == 0 || frame == frameCount - 1) {
                            println("APHROVAA_PROGRESS:FRAMECOUNT:TOTAL".replace("FRAMECOUNT", (frame + 1).toString()).replace("TOTAL", frameCount.toString()))
                        }
                    }
                    check(engine.loadErrors.isEmpty()) { "Effect loading errors: " + engine.loadErrors }
                }
                val command = listOf(
                    System.getenv("FFMPEG") ?: "ffmpeg", "-y",
                    "-framerate", scene.fps.toString(),
                    "-i", frames.resolve("frame-%06d.png").absolutePath,
                    "-an", "-c:v", "libx264", "-preset", "veryfast",
                    "-crf", "20", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", output.absolutePath,
                )
                val process = ProcessBuilder(command).inheritIO().start()
                check(process.waitFor() == 0) { "FFmpeg MP4 encoding failed" }
                check(output.isFile && output.length() > 1024) { "MP4 output is missing or too small" }
                println("APHROVAA_OUTPUT:" + output.absolutePath)
            } finally {
                frames.deleteRecursively()
            }
            return
        }
'''
# Make media-loading failures fatal instead of silently rendering an empty scene.
engine = Path("AbsentMotion/pc/src/main/kotlin/app/absentmotion/pc/engine/DesktopEngine.kt")
engine_source = engine.read_text(encoding="utf-8")
# Native DesktopNative.setScene parses the XML before media loading. Strip empty
# Alight Motion placeholders from the serialized scene before handing it to JNI.
old_scene = '        val error = DesktopNative.setScene(handle, prepare(value.node).toXml())\n'
new_scene = '''        // The native C++ parser only marks imported Alight Motion layers when
        // the root carries alightImport="true". Kotlin detects older exports via
        // amver, so propagate that fact before handing the scene to JNI.
        val preparedNode = prepare(value.node)
        val importedNode = if (value.fromAlight && preparedNode["alightImport"] != "true") {
            preparedNode.with("alightImport", "true")
        } else preparedNode
        val sceneXml = importedNode.toXml().replace(
            Regex("""\s+[\w:-]+\s*=\s*(['"])amproj:null\1""", RegexOption.IGNORE_CASE),
            "",
        )
        check(!value.fromAlight || importedNode["alightImport"] == "true") {
            "APHROVAA_ALIGHT_IMPORT_FLAG_MISSING: expected alightImport=true for imported scene"
        }
        println("APHROVAA_NATIVE_SCENE_DIAG: fromAlight=" + value.fromAlight + " rootAlightImport=" + importedNode["alightImport"] + " serialized=" + sceneXml.contains("alightImport=\\"true\\""))
        val error = DesktopNative.setScene(handle, sceneXml)
'''
if old_scene in engine_source:
    engine_source = engine_source.replace(old_scene, new_scene, 1)
elif 'val sceneXml = prepare(value.node).toXml().replace(' not in engine_source:
    raise SystemExit("Could not find DesktopEngine setScene XML parse line")
# Audio declarations are not still images; only register media the desktop renderer supports.
old_declared = '        val declared = value.media.associate { it.uri to (it.node["type"] ?: "").startsWith("video/") }\n'
new_declared = '        val declared = value.media.filter {\n            val type = it.node["type"].orEmpty()\n            !it.uri.isNullOrBlank() && it.uri != "amproj:null" && (type.startsWith("image/") || type.startsWith("video/"))\n        }.associate { it.uri to it.node["type"].orEmpty().startsWith("video/") }\n'
if old_declared in engine_source:
    engine_source = engine_source.replace(old_declared, new_declared, 1)
elif "value.media.filter" not in engine_source:
    raise SystemExit("Could not find DesktopEngine declared media block")
old_media = """            val file = resolve(uri, base) ?: return@forEach
            if (video) {
                runCatching { videos[uri] = app.absentmotion.media.MediaEngine.current.videoSource(file) }
            } else DesktopNative.setPicture(handle, uri, file.absolutePath, value.fromAlight)
"""
new_media = """            // Ignore empty Alight Motion media-slot sentinels before resolving files.
            val compactUri = uri.filter { it.isLetterOrDigit() || it == ':' || it == '/' || it == '.' || it == '_' || it == '-' }
            if (uri.isBlank() || compactUri.trimEnd('.', ',', ';').equals("amproj:null", ignoreCase = true) || compactUri.trimEnd('.', ',', ';').equals("null", ignoreCase = true)) {
                println("APHROVAA_MEDIA_PLACEHOLDER_SKIPPED: uri=$uri")
                return@forEach
            }
            val file = resolve(uri, base)
                ?: error("APHROVAA_MEDIA_MISSING: no local file for URI=$uri (base=$base repo=$repo)")
            check(file.isFile && file.length() > 0) { "APHROVAA_MEDIA_EMPTY: $file" }
            if (video) {
                val source = app.absentmotion.media.MediaEngine.current.videoSource(file)
                // Prime the native texture with a real first frame. Later null frames
                // can safely retain the last uploaded frame instead of starting black.
                val firstFrame = source.frame(0)
                    ?: error("APHROVAA_VIDEO_FIRST_FRAME_DECODE_FAILED: URI=$uri file=$file")
                check(DesktopNative.setFrame(handle, uri, firstFrame.width, firstFrame.height, firstFrame.rgba)) {
                    "APHROVAA_VIDEO_FIRST_FRAME_UPLOAD_FAILED: URI=$uri file=$file"
                }
                videos[uri] = source
                println("APHROVAA_MEDIA_VIDEO_LOADED: $uri -> ${file.name} (${file.length()} bytes); first frame ${firstFrame.width}x${firstFrame.height} primed")
            } else {
                check(DesktopNative.setPicture(handle, uri, file.absolutePath, false)) {
                    "APHROVAA_MEDIA_IMAGE_DECODE_FAILED: URI=$uri file=$file"
                }
                println("APHROVAA_MEDIA_IMAGE_LOADED: $uri -> ${file.name} (${file.length()} bytes)")
            }
"""
if old_media in engine_source:
    engine_source = engine_source.replace(old_media, new_media, 1)
elif "APHROVAA_MEDIA_MISSING" not in engine_source:
    raise SystemExit("Could not find DesktopEngine media loading block")
old_used = '        val used = value.layers.flatMap { l -> listOfNotNull(l.node["fillImage"]?.let { it to false }, l.node["fillVideo"]?.let { it to true }) }.toMap()\n'
new_used = '''        // Alight Motion may leave empty media slots as the sentinel URI "amproj:null".
        // They are placeholders, not files to load; ignore them while resolving actual assets.
        val used = value.layers.flatMap { l ->
            listOfNotNull(
                l.node["fillImage"]?.takeUnless { it.isBlank() || it == "amproj:null" }?.let { it to false },
                l.node["fillVideo"]?.takeUnless { it.isBlank() || it == "amproj:null" }?.let { it to true },
            )
        }.toMap()
'''
if old_used in engine_source:
    engine_source = engine_source.replace(old_used, new_used, 1)
elif '"amproj:null"' not in engine_source:
    raise SystemExit("Could not find DesktopEngine used media block")

old_iteration = '        (used + declared).forEach { (uri, video) ->\n'
new_iteration = '''        // Filter the merged map too: placeholders can survive in either source.
        (used + declared).filterKeys { uri ->
            val compact = uri.filter { it.isLetterOrDigit() || it == ':' || it == '/' || it == '.' || it == '_' || it == '-' }
            uri.isNotBlank() && !compact.trimEnd('.', ',', ';').equals("amproj:null", ignoreCase = true) && !compact.trimEnd('.', ',', ';').equals("null", ignoreCase = true)
        }.forEach { (uri, video) ->
'''
if old_iteration in engine_source:
    engine_source = engine_source.replace(old_iteration, new_iteration, 1)
elif 'filterKeys { uri ->' not in engine_source:
    raise SystemExit("Could not find DesktopEngine merged media iteration")

old_frame = """                source.frame(sourceTime)?.let { DesktopNative.setFrame(handle, uri, it.width, it.height, it.rgba) }
"""
new_frame = """                // A clip can outlast its decodable source by a frame due to rounded timing.
                // Keep the last successfully uploaded frame instead of aborting the whole render.
                source.frame(sourceTime)?.let { decoded ->
                    check(DesktopNative.setFrame(handle, uri, decoded.width, decoded.height, decoded.rgba)) {
                        "APHROVAA_VIDEO_FRAME_UPLOAD_FAILED: URI=$uri timeMs=$sourceTime"
                    }
                }
"""
if old_frame in engine_source:
    engine_source = engine_source.replace(old_frame, new_frame, 1)
elif "APHROVAA_VIDEO_DECODE_FAILED" not in engine_source:
    raise SystemExit("Could not find DesktopEngine video frame upload block")
# Instrument the native media lookup path in the temporary AbsentMotion checkout.
# This confirms whether DrawMedia can retrieve the decoded images by URI/layer.
native = Path("AbsentMotion/pc/native/desktop_jni.cpp")
native_source = native.read_text(encoding="utf-8")
if "APHROVAA_NATIVE_MEDIA_LOOKUP" not in native_source:
    if '#include <map>\n' not in native_source:
        raise SystemExit("Could not find native C++ include insertion point")
    native_source = native_source.replace('#include <map>\n', '#include <map>\n#include <set>\n#include <cstdio>\n#include <cstdlib>\n', 1)
    old_lookup = """    am::MediaPictures media() {
        return [this](const std::string& uri, int64_t layer) -> sk_sp<SkImage> {
            auto found = layerPictures.find({uri, layer});
            if (found != layerPictures.end()) return found->second;
            auto it = pictures.find(uri);
            return it == pictures.end() ? nullptr : it->second;
        };
    }
"""
    new_lookup = """    am::MediaPictures media() {
        return [this](const std::string& uri, int64_t layer) -> sk_sp<SkImage> {
            auto found = layerPictures.find({uri, layer});
            auto it = pictures.find(uri);
            sk_sp<SkImage> image = found != layerPictures.end() ? found->second : (it != pictures.end() ? it->second : nullptr);
            static std::mutex diagMutex;
            static std::set<std::pair<std::string, int64_t>> diagSeen;
            bool first = false;
            {
                std::lock_guard<std::mutex> lock(diagMutex);
                first = diagSeen.insert({uri, layer}).second;
            }
            if (first) {
                std::fprintf(stderr,
                    "APHROVAA_NATIVE_MEDIA_LOOKUP: uri=%s layer=%lld foundLayer=%d foundGlobal=%d width=%d height=%d layerPictures=%zu pictures=%zu\\n",
                    uri.c_str(), (long long)layer, found != layerPictures.end(), it != pictures.end(),
                    image ? image->width() : 0, image ? image->height() : 0, layerPictures.size(), pictures.size());
            }
            return image;
        };
    }
"""
    if old_lookup not in native_source:
        raise SystemExit("Could not find native Desktop::media callback")
    native_source = native_source.replace(old_lookup, new_lookup, 1)
    old_install = """    d->pictures[key] = image;
    return true;
}
JNIEXPORT jboolean JNICALL JNI(setFrame)"""
    new_install = """    d->pictures[key] = image;
    std::fprintf(stderr, "APHROVAA_NATIVE_MEDIA_INSTALL: uri=%s width=%d height=%d opaque=%d colorType=%d\\n",
        key.c_str(), image->width(), image->height(), image->isOpaque(), (int)image->colorType());
    return true;
}
JNIEXPORT jboolean JNICALL JNI(setFrame)"""
    if old_install not in native_source:
        raise SystemExit("Could not find native setPicture install point")
    native_source = native_source.replace(old_install, new_install, 1)
    native.write_text(native_source, encoding="utf-8")
    print("Patched native media lookup diagnostics")
else:
    print("Native media lookup diagnostics already present")

# Instrument DrawMedia itself: the lookup callback can succeed even when the
# layer geometry is empty or the decoded image has unusable pixel content.
scene_cpp = Path("AbsentMotion/shared/cpp/scene.cpp")
scene_source = scene_cpp.read_text(encoding="utf-8")
if "APHROVAA_DRAW_MEDIA_DIAG" not in scene_source:
    old_media_draw = """    auto image = pictures(uri, layer.id);
    if (!image && sprite.active) image = pictures(layer.mediaUri, layer.id);
    if (!image) return;
    const SkRect bounds = path.getBounds();
"""
    new_media_draw = """    auto image = pictures(uri, layer.id);
    if (!image && sprite.active) image = pictures(layer.mediaUri, layer.id);
    static std::set<int64_t> aphrovaaDrawSeen;
    if (aphrovaaDrawSeen.insert(layer.id).second) {
        const SkRect diagnosticBounds = path.getBounds();
        uint8_t rgba[4] = {0, 0, 0, 0};
        bool sampleOk = false;
        if (image && image->width() > 0 && image->height() > 0) {
            const SkImageInfo sampleInfo = SkImageInfo::Make(1, 1, kRGBA_8888_SkColorType, kUnpremul_SkAlphaType);
            sampleOk = image->readPixels(sampleInfo, rgba, 4, image->width() / 2, image->height() / 2);
        }
        std::fprintf(stderr,
            "APHROVAA_DRAW_MEDIA_DIAG: id=%lld kind=%s fillType=%s uri=%s found=%d pathEmpty=%d bounds=%.2f,%.2f,%.2f,%.2f opacity=%.4f t=%.4f timeMs=%.2f image=%dx%d colorType=%d alphaType=%d sampleOk=%d rgba=%u,%u,%u,%u\\n",
            (long long)layer.id, layer.kind.c_str(), layer.fillType.c_str(), uri.c_str(), image != nullptr,
            path.isEmpty(), diagnosticBounds.left(), diagnosticBounds.top(), diagnosticBounds.right(), diagnosticBounds.bottom(),
            opacity, t, timeMs, image ? image->width() : 0, image ? image->height() : 0,
            image ? (int)image->colorType() : -1, image ? (int)image->alphaType() : -1,
            sampleOk, rgba[0], rgba[1], rgba[2], rgba[3]);
        if (image && !path.isEmpty() && opacity > 0.0001f &&
            diagnosticBounds.width() > 1.0f && diagnosticBounds.height() > 1.0f) {
            std::fprintf(stderr,
                "APHROVAA_MEDIA_DRAW_READY: id=%lld uri=%s bounds=%.2f,%.2f,%.2f,%.2f opacity=%.4f\\n",
                (long long)layer.id, uri.c_str(), diagnosticBounds.left(), diagnosticBounds.top(),
                diagnosticBounds.right(), diagnosticBounds.bottom(), opacity);
        }
    }
    if (!image) return;
    const SkRect bounds = path.getBounds();
"""
    if old_media_draw not in scene_source:
        raise SystemExit("Could not find shared DrawMedia media lookup block")
    scene_source = scene_source.replace(old_media_draw, new_media_draw, 1)
    scene_cpp.write_text(scene_source, encoding="utf-8")
    print("Patched DrawMedia geometry and decoded-pixel diagnostics")
else:
    print("DrawMedia diagnostics already present")

# Probe the Skia canvas and native readback independently. The small red
# diagnostic square is deliberately too small to pass the production color
# threshold; it only tells us whether canvas drawing/readPixels work.
native_source = native.read_text(encoding="utf-8")
if "APHROVAA_CANVAS_PROBE" not in native_source:
    old_render = """    DrawCounted(canvas, d, time, fx);
    am::SetFastShutterBlur(false);
    return surface->readPixels(info, e->GetDirectBufferAddress(buffer), (size_t)w * 4, 0, 0);
"""
    new_render = """    DrawCounted(canvas, d, time, fx);
    const bool aphrovaaProbeEnabled = std::getenv("APHROVAA_CANVAS_PROBE") != nullptr;
    if (aphrovaaProbeEnabled) {
        SkPaint aphrovaaProbePaint;
        aphrovaaProbePaint.setColor(SK_ColorRED);
        canvas->drawRect(SkRect::MakeXYWH(0, 0, 16, 16), aphrovaaProbePaint);
    }
    am::SetFastShutterBlur(false);
    const bool aphrovaaReadOk = surface->readPixels(info, e->GetDirectBufferAddress(buffer), (size_t)w * 4, 0, 0);
    if (aphrovaaReadOk && aphrovaaProbeEnabled) {
        const auto* p = (const uint8_t*)e->GetDirectBufferAddress(buffer);
        const size_t probe = ((size_t)10 * (size_t)w + 10) * 4;
        const size_t center = ((size_t)(height / 2) * (size_t)w + (size_t)(w / 2)) * 4;
        std::fprintf(stderr,
            "APHROVAA_CANVAS_PROBE: probeBGRA=%u,%u,%u,%u centerBGRA=%u,%u,%u,%u\\n",
            p[probe], p[probe + 1], p[probe + 2], p[probe + 3],
            p[center], p[center + 1], p[center + 2], p[center + 3]);
    }
    return aphrovaaReadOk;
"""
    if old_render not in native_source:
        raise SystemExit("Could not find native render readPixels block")
    native_source = native_source.replace(old_render, new_render, 1)
    native.write_text(native_source, encoding="utf-8")
    print("Added isolated Skia canvas/readback color probe")
else:
    print("Skia canvas/readback probe already present")

engine.write_text(engine_source, encoding="utf-8")
print("Patched DesktopEngine media loading and decode validation")

main.write_text(source.replace(needle, branch + needle, 1), encoding="utf-8")
print("Injected --render-video into temporary AbsentMotion checkout")
