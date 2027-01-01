#!/usr/bin/env python3
"""Release automation helpers for opencode-goal-cycle-plugin. Standard library only.

Subcommands:
  plan                              Decide whether a release is needed and which version to use.
  prepare VERSION PREVIOUS_TAG      Bump package.json/package-lock.json/gui/plugin.toml and add a CHANGELOG section.
"""

import argparse
import datetime
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REPO_URL = "https://github.com/SheilKumar/opencode-goal-cycle-plugin"
VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
SUBJECT_RE = re.compile(r"^([A-Za-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$")
BREAKING_RE = re.compile(r"(?mi)^BREAKING[ -]CHANGE:\s*(.+)$")


def git(*args):
    return subprocess.run(
        ["git", *args], cwd=ROOT, check=True, capture_output=True, text=True
    ).stdout


def fail(message):
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(1)


def parse_version(text):
    found = VERSION_RE.match(text)
    if not found:
        fail(f"'{text}' is not MAJOR.MINOR.PATCH")
    return tuple(int(part) for part in found.groups())


def format_version(parts):
    return ".".join(str(part) for part in parts)


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def package_version():
    path = ROOT / "package.json"
    if not path.exists():
        fail("package.json not found")
    try:
        data = json.loads(path.read_text())
    except json.JSONDecodeError as error:
        fail(f"package.json is not valid JSON: {error}")
    version = data.get("version")
    if not isinstance(version, str) or not VERSION_RE.match(version):
        fail("no valid MAJOR.MINOR.PATCH version in package.json")
    return version


def set_package_version(version):
    path = ROOT / "package.json"
    data = json.loads(path.read_text())
    data["version"] = version
    write_json(path, data)

    lock_path = ROOT / "package-lock.json"
    if lock_path.exists():
        lock = json.loads(lock_path.read_text())
        lock["version"] = version
        packages = lock.get("packages")
        if isinstance(packages, dict) and isinstance(packages.get(""), dict):
            packages[""]["version"] = version
        write_json(lock_path, lock)

    plugin_path = ROOT / "gui" / "plugin.toml"
    if plugin_path.exists():
        text = plugin_path.read_text()
        updated, count = re.subn(r'(?m)^version\s*=\s*"[^"]*"', f'version = "{version}"', text)
        if count != 1:
            fail("gui/plugin.toml must contain exactly one version line")
        plugin_path.write_text(updated)


def last_tag():
    try:
        return git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*").strip()
    except subprocess.CalledProcessError:
        return None


def tag_exists(tag):
    result = subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"refs/tags/{tag}"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    return result.returncode == 0


def commits_since(tag):
    span = f"{tag}..HEAD" if tag else "HEAD"
    raw = git("log", span, "--no-merges", "--format=%B%x1e")
    commits = []
    for chunk in raw.split("\x1e"):
        message = chunk.strip()
        if not message:
            continue
        subject = message.splitlines()[0].strip()
        if subject.startswith(("Merge ", "Release v", "chore(release):")):
            continue
        commits.append((subject, message))
    return commits


def bump_kind(commits):
    kind = "patch"
    for subject, message in commits:
        match = SUBJECT_RE.match(subject)
        commit_type = match.group(1).lower() if match else ""
        breaking = bool(match and match.group(3)) or BREAKING_RE.search(message)
        if breaking:
            return "major"
        if commit_type == "feat":
            kind = "minor"
    return kind


def next_version(current, kind):
    major, minor, patch = parse_version(current)
    if kind == "major":
        return format_version((major + 1, 0, 0))
    if kind == "minor":
        return format_version((major, minor + 1, 0))
    return format_version((major, minor, patch + 1))


def plan():
    current = package_version()
    latest = last_tag()
    current_tagged = tag_exists(f"v{current}")

    if not current_tagged:
        # A version was bumped manually on the branch; release it as-is.
        release = True
        version = current
        bump = False
        kind = "manual"
        previous = latest or ""
    else:
        baseline = current
        if latest:
            latest_version = latest.lstrip("v")
            if parse_version(latest_version) > parse_version(current):
                baseline = latest_version
        commits = commits_since(latest)
        if not commits:
            release = False
            version = current
            bump = False
            kind = "none"
            previous = latest or ""
        else:
            kind = bump_kind(commits)
            version = next_version(baseline, kind)
            release = True
            bump = True
            previous = latest or ""

    outputs = {
        "version": version,
        "tag": f"v{version}",
        "release": "true" if release else "false",
        "bump": "true" if bump else "false",
        "kind": kind,
        "previous": previous,
    }
    for key, value in outputs.items():
        print(f"{key}={value}")


def categorize(subject):
    match = SUBJECT_RE.match(subject)
    if not match:
        return "Changed", subject
    commit_type = match.group(1).lower()
    summary = match.group(4).strip()
    summary = summary[:1].upper() + summary[1:]
    if commit_type == "feat":
        return "Added", summary
    if commit_type == "fix":
        return "Fixed", summary
    if commit_type == "security":
        return "Security", summary
    if commit_type in ("perf", "refactor", "docs", "chore", "ci", "test", "build", "style"):
        return "Changed", summary
    return "Changed", summary


def render_changelog_section(version, previous):
    commits = commits_since(previous or None)
    groups = {
        "Added": [],
        "Changed": [],
        "Deprecated": [],
        "Removed": [],
        "Fixed": [],
        "Security": [],
    }
    breaking = []
    for subject, message in commits:
        match = SUBJECT_RE.match(subject)
        if match and match.group(3):
            breaking.append(match.group(4).strip())
        for found in BREAKING_RE.findall(message):
            breaking.append(found.strip())
        group, summary = categorize(subject)
        groups[group].append(summary)

    lines = [f"## [{version}] - {datetime.date.today().isoformat()}", ""]
    if breaking:
        lines.append("### Breaking changes")
        lines.extend(f"- {item}" for item in breaking)
        lines.append("")
    for name, entries in groups.items():
        if not entries:
            continue
        lines.append(f"### {name}")
        lines.extend(f"- {entry}" for entry in entries)
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def update_changelog(version, previous):
    path = ROOT / "CHANGELOG.md"
    if not path.exists():
        path.write_text("# Changelog\n\n## [Unreleased]\n")
    text = path.read_text()
    section = render_changelog_section(version, previous)
    marker = "## [Unreleased]"
    if marker in text:
        head, rest = text.split(marker, 1)
        # Keep the Unreleased heading and its trailing blank line before the new section.
        rest = rest.lstrip("\n")
        text = f"{head}{marker}\n\n{section}\n{rest}"
    else:
        text = f"{text.rstrip()}\n\n{section}"

    tag = f"v{version}"
    link_line = f"[{version}]: {REPO_URL}/releases/tag/{tag}"
    unreleased_re = re.compile(r"^\[Unreleased\]:.*$", re.M)
    if unreleased_re.search(text):
        lines = text.splitlines()
        out = []
        for line in lines:
            if line.startswith("[Unreleased]:"):
                out.append(f"[Unreleased]: {REPO_URL}/compare/{tag}...main")
                out.append(link_line)
            elif line.strip() == link_line:
                continue
            else:
                out.append(line)
        text = "\n".join(out) + "\n"
    else:
        text = text.rstrip() + f"\n\n[Unreleased]: {REPO_URL}/compare/{tag}...main\n{link_line}\n"
    path.write_text(text)


def prepare(version, previous):
    parse_version(version)
    set_package_version(version)
    update_changelog(version, previous)
    print(f"Prepared release v{version}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("plan", help="print release decision as key=value lines")
    prep = sub.add_parser("prepare", help="bump package.json, package-lock.json, gui/plugin.toml, and CHANGELOG.md")
    prep.add_argument("version")
    prep.add_argument("previous", nargs="?", default="")
    args = parser.parse_args()
    if args.command == "plan":
        plan()
    elif args.command == "prepare":
        prepare(args.version, args.previous)


if __name__ == "__main__":
    main()
