#!/usr/bin/env python3
"""Install a separate Relay layout on the desktop, or bundle it for another machine."""
import argparse
import json
import os
from pathlib import Path
import tempfile
import zipfile


def files():
    base = Path(__file__).resolve().parents[1] / "defaults"
    yield "__main__.py", Path(__file__).read_bytes()
    for name in ("main.js", "thread.js", "conversation.js", "util.js", "mod.json"):
        data = (base / "mods/agents" / name).read_bytes()
        yield name, data.replace(b'mod: "agents"', b'mod: "relay-agents"')


def install(home, contents):
    main = home / "layouts/main.json"
    if not main.is_file():
        raise SystemExit(f"Run this on the desktop with Herdr installed. Cannot find {main}")
    layout = json.loads(main.read_text())

    def switch(node):
        if node.get("content", {}).get("mod") == "agents":
            node["content"]["mod"] = "relay-agents"
            return True
        return any(switch(child) for child in node.get("children", []))

    if not switch(layout):
        raise SystemExit(f"No Agents panel found in {main}")
    dest = home / "mods/relay-agents"
    target = main.with_name("relay.json")
    data = (json.dumps(layout, indent=2, ensure_ascii=False) + "\n").encode()
    if dest.exists() or target.exists():
        if target.is_file() and target.read_bytes() == data and all(
                (dest / k).is_file() and (dest / k).read_bytes() == v for k, v in contents.items()):
            return
        raise SystemExit("A different Relay layout or mod already exists. Left both untouched.")
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        stage = Path(tmp) / "relay-agents"
        stage.mkdir()
        for name, content in contents.items():
            (stage / name).write_bytes(content)
        staged_layout = Path(tmp) / "relay.json"
        staged_layout.write_bytes(data)
        stage.rename(dest)
        os.link(staged_layout, target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=Path(os.environ.get("HERDR_APP_HOME", "~/.config/herdr-app")).expanduser())
    parser.add_argument("--bundle", type=Path, help="Build a portable .pyz for the machine running the Herdr window")
    args = parser.parse_args()
    archive = Path(__file__).resolve().parent
    if zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as bundle:
            contents = {name: bundle.read(name) for name in ("main.js", "thread.js", "conversation.js", "util.js", "mod.json")}
    elif args.bundle:
        with zipfile.ZipFile(args.bundle, "x", zipfile.ZIP_DEFLATED) as bundle:
            for name, content in files():
                bundle.writestr(name, content)
        return
    else:
        contents = dict(files())
        contents.pop("__main__.py")
    install(args.home, contents)
    print("Relay layout ready. To display it, run herdr-app do layout.switch --name relay")


if __name__ == "__main__":
    main()
