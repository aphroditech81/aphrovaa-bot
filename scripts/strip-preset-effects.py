#!/usr/bin/env python3
"""Create a diagnostic copy of an Alight Motion preset with all effect nodes removed."""
from pathlib import Path
import argparse
import xml.etree.ElementTree as ET

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source")
    parser.add_argument("output")
    args = parser.parse_args()
    source = Path(args.source)
    output = Path(args.output)
    tree = ET.parse(source)
    root = tree.getroot()
    removed = 0
    for parent in root.iter():
        for child in list(parent):
            if child.tag.rsplit("}", 1)[-1].lower() == "effect":
                parent.remove(child)
                removed += 1
    tree.write(output, encoding="utf-8", xml_declaration=True)
    print(f"APHROVAA_EFFECT_DIAGNOSTIC: removed={removed} output={output}")
    if removed == 0:
        print("APHROVAA_EFFECT_DIAGNOSTIC: no effect nodes; fallback is an unchanged copy")

if __name__ == "__main__":
    main()
