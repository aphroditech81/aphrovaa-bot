#!/usr/bin/env python3
"""Bind uploaded APHROVAA media files to the media URIs declared by an Alight Motion XML preset."""
from pathlib import Path
import argparse
import xml.etree.ElementTree as ET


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
        kind = "video" if node.attrib.get("type", "").lower().startswith("video/") else "photo"
        if not old_uri or not node.attrib.get("type", "").lower().startswith(("image/", "video/")):
            continue
        try:
            uploaded = next(queues[kind])
        except StopIteration:
            raise SystemExit(f"Missing uploaded {kind} for preset media URI: {old_uri}")
        if not uploaded.is_file():
            raise SystemExit(f"Uploaded media is missing: {uploaded}")
        new_uri = uploaded.as_uri()
        replacements[old_uri] = (new_uri, kind, uploaded)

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

    for node in declarations:
        old_uri = node.attrib.get("uri", "")
        if old_uri in replacements:
            new_uri, kind, uploaded = replacements[old_uri]
            node.set("uri", new_uri)
            node.set("filename", uploaded.name)
            node.set("type", "video/mp4" if kind == "video" else ("image/png" if uploaded.suffix.lower() == ".png" else "image/jpeg"))
            node.set("size", str(uploaded.stat().st_size))

    tree.write(xml_path, encoding="utf-8", xml_declaration=True)
    print(f"Bound {len(replacements)} media files to preset XML")


if __name__ == "__main__":
    main()
