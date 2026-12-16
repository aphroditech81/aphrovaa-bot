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
                    for (frame in 0 until frameCount) {
                        val image = engine.render(scene.frameTime(frame), width.coerceAtLeast(2), height.coerceAtLeast(2))
                        val file = frames.resolve("frame-%06d.png".format(frame))
                        check(ImageIO.write(image, "png", file)) { "Could not write frame $frame" }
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
main.write_text(source.replace(needle, branch + needle, 1), encoding="utf-8")
print("Injected --render-video into temporary AbsentMotion checkout")
