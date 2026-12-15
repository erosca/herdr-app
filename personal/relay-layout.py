#!/usr/bin/env python3
"""Install a separate Relay layout on the desktop, or bundle it for another machine."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import zipfile

# What the last install wrote, so that a later one may replace it while nobody edited it.
MANIFEST = "relay-layout.installed.json"


def files():
    base = Path(__file__).resolve().parents[1] / "defaults"
    yield "__main__.py", Path(__file__).read_bytes()
    for name in ("main.js", "thread.js", "conversation.js", "util.js", "mod.json"):
        data = (base / "mods/agents" / name).read_bytes()
        yield name, data.replace(b'mod: "agents"', b'mod: "relay-agents"')


def digests(dest, target):
    """The SHA-256 of each file there now, by its path under the Herdr home."""
    found = {f"layouts/{target.name}": hashlib.sha256(target.read_bytes()).hexdigest()} if target.is_file() else {}
    if dest.is_dir():
        for path in sorted(dest.iterdir()):
            found[f"mods/{dest.name}/{path.name}"] = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else "dir"
    return found


def install(home, contents, replace=False):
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
    wanted = {f"layouts/{target.name}": hashlib.sha256(data).hexdigest(),
              **{f"mods/{dest.name}/{k}": hashlib.sha256(v).hexdigest() for k, v in contents.items()}}
    record = home / MANIFEST

    def remember():
        with tempfile.NamedTemporaryFile("w", dir=home, delete=False) as out:
            json.dump(wanted, out, indent=1)
        os.replace(out.name, record)

    if dest.exists() or target.exists():
        there = digests(dest, target)
        if there == wanted:
            if not record.is_file():
                remember()
            return "current"
        try:
            ours = json.loads(record.read_text()) == there
        except (OSError, ValueError):
            ours = False
        if not ours and not replace:
            raise SystemExit("A different Relay layout or mod already exists: not this script's install, or edited since. "
                             "Left both untouched. Run again with --replace to move them to relay-layout-backups/ first.")
        if not ours:  # someone's own files: kept, outside mods/ so that Herdr loads no second copy
            backup = home / "relay-layout-backups" / time.strftime("%Y%m%d-%H%M%S")
            backup.mkdir(parents=True)
            for old in (dest, target):
                if old.exists():
                    shutil.move(str(old), str(backup / old.name))
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        stage = Path(tmp) / "relay-agents"
        stage.mkdir()
        for name, content in contents.items():
            (stage / name).write_bytes(content)
        staged_layout = Path(tmp) / "relay.json"
        staged_layout.write_bytes(data)
        if dest.exists():  # this script's own earlier copy, unedited: swapped out whole
            dest.rename(Path(tmp) / "previous")
        dest.parent.mkdir(exist_ok=True)
        stage.rename(dest)
        os.replace(staged_layout, target)
    remember()
    return "installed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=Path(os.environ.get("HERDR_APP_HOME", "~/.config/herdr-app")).expanduser())
    parser.add_argument("--bundle", type=Path, help="Build a portable .pyz for the machine running the Herdr window")
    parser.add_argument("--replace", action="store_true",
                        help="Replace a Relay layout or mod this script did not install, or that was edited, after moving it to relay-layout-backups/")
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
    done = install(args.home, contents, args.replace)
    print("Relay layout already current." if done == "current" else
          "Relay layout ready. To display it, run herdr-app do layout.switch --name relay")


if __name__ == "__main__":
    main()
