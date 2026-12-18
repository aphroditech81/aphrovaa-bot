#!/usr/bin/env python3
"""Bind uploaded APHROVAA media files to an Alight Motion XML preset and remove empty media-slot sentinels."""
from pathlib import Path
import argparse
import xml.etree.ElementTree as ET


EMPTY_MEDIA_URIS = {"amproj:null", "null"}


def is_empty_media_uri(value):
    return value is None or value.strip().lower() in EMPTY_MEDIA_URIS


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("xml")
    parser.add_argument("media_dir")
    args = parser.parse_args()

    xml_path = Path(args.xml).resolve()
    media_dir = Path(args.media_dir).resolve()
    tree = ET.parse(xml_path)
    root = tree.getroot()

    photos = sorted(media_dir.glob("input-photo-*"), key=lambda p: int(p.stem.rsplit("-", 1)[1]))
    videos = sorted(media_dir.glob("input-video-*"), key=lambda p: int(p.stem.rsplit("-", 1)[1]))
    queues = {"photo": iter(photos), "video": iter(videos)}
    replacements = {}

    declarations = [node for node in root.iter() if node.tag.rsplit("}", 1)[-1] == "media"]
    for node in declarations:
        old_uri = node.attrib.get("uri", "")
        media_type = node.attrib.get("type", "").lower()
        kind = "video" if media_type.startswith("video/") else "photo"
        if is_empty_media_uri(old_uri) or not media_type.startswith(("image/", "video/")):
            continue
        # Repeated declarations of the same URI refer to one asset. Reuse its
        # already assigned upload instead of consuming another Telegram file.
        if old_uri in replacements:
            new_uri, existing_kind, uploaded = replacements[old_uri]
            node.set("uri", new_uri)
            node.set("filename", uploaded.name)
            node.set("type", "video/mp4" if existing_kind == "video" else ("image/png" if uploaded.suffix.lower() == ".png" else "image/jpeg"))
            node.set("size", str(uploaded.stat().st_size))
            continue
        try:
            uploaded = next(queues[kind])
        except StopIteration:
            raise SystemExit(f"Missing uploaded {kind} for preset media URI: {old_uri}")
        if not uploaded.is_file() or uploaded.stat().st_size <= 0:
            raise SystemExit(f"Uploaded media is missing or empty: {uploaded}")

        new_uri = uploaded.as_uri()
        replacements[old_uri] = (new_uri, kind, uploaded)
        node.set("uri", new_uri)
        node.set("filename", uploaded.name)
        node.set("type", "video/mp4" if kind == "video" else ("image/png" if uploaded.suffix.lower() == ".png" else "image/jpeg"))
        node.set("size", str(uploaded.stat().st_size))

    if not replacements:
        raise SystemExit("No image/video media declarations found in preset XML")

    for node in root.iter():
        for key, value in list(node.attrib.items()):
            if value in replacements and key in {"uri", "fillImage", "fillVideo", "src", "original", "result"}:
                new_uri, kind, uploaded = replacements[value]
                if key == "fillImage" and kind == "video":
                    node.attrib.pop("fillImage", None)
                    node.set("fillVideo", new_uri)
                elif key == "fillVideo" and kind == "photo":
                    node.attrib.pop("fillVideo", None)
                    node.set("fillImage", new_uri)
                else:
                    node.set(key, new_uri)

    # Alight Motion exports unused media slots as amproj:null. They are not assets.
    # Remove those declarations and layer references before Scene.parse/renderer setup.
    parents = {child: parent for parent in root.iter() for child in parent}
    removed = 0
    for node in list(root.iter()):
        if node.tag.rsplit("}", 1)[-1] == "media" and is_empty_media_uri(node.attrib.get("uri")):
            parent = parents.get(node)
            if parent is not None:
                parent.remove(node)
                removed += 1
                continue
        # Parser aliases may come from other source attributes such as "value".
        # Remove the sentinel from every attribute before Scene.parse sees it.
        for key, value in list(node.attrib.items()):
            if is_empty_media_uri(value):
                node.attrib.pop(key, None)
                removed += 1
        if node.text and is_empty_media_uri(node.text):
            node.text = None
            removed += 1

    # Guard against a sentinel surviving under a different XML nesting structure.
    leftovers = [
        (node.tag, key, value)
        for node in root.iter()
        for key, value in node.attrib.items()
        if is_empty_media_uri(value)
    ]
    if leftovers:
        raise SystemExit(f"Empty media URI sentinel remains after cleanup: {leftovers[:5]}")

    tree.write(xml_path, encoding="utf-8", xml_declaration=True)
    print(f"Bound {len(replacements)} media files to preset XML; removed {removed} empty media placeholders")


if __name__ == "__main__":
    main()
