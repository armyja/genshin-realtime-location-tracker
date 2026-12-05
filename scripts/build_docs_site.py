"""Mirror canonical Markdown pages into the Hugo site and adjust their links."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re


@dataclass(frozen=True)
class DocSpec:
    source: str
    slug: str
    weight: int
    link_title: str


DOCS: tuple[DocSpec, ...] = (
    DocSpec("docs/architecture.md", "architecture", 10, "系统架构"),
    DocSpec("docs/PROJECT-AND-DATA-POLICY.md", "data-policy", 20, "项目用途与数据边界"),
    DocSpec("apps/android/README.md", "android", 30, "安卓悬浮窗"),
    DocSpec("apps/android/docs/point-filter-and-mark-history.md", "point-filter-and-mark-history", 35, "点位过滤与操作历史"),
    DocSpec("services/tracker/README.md", "tracker", 40, "截图定位服务"),
    DocSpec("services/point-api/README.md", "point-api", 50, "本地点位 API"),
    DocSpec("plugins/userscript/README.md", "userscript", 60, "地图用户脚本"),
    DocSpec("docs/build-and-release.md", "build-and-release", 70, "构建与发版"),
)

LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
REPO_BLOB = "https://github.com/armyja/genshin-realtime-location-tracker/blob/main"


def extract_title_description(raw: str, fallback: str) -> tuple[str, str, str]:
    lines = raw.splitlines()
    title = fallback
    body_start = 0
    for i, line in enumerate(lines):
        if line.strip().startswith("# "):
            title = line.strip()[2:].strip()
            body_start = i + 1
            break
    body_lines = lines[body_start:]
    description = ""
    for line in body_lines:
        text = line.strip()
        if not text or text.startswith(("#", "```", "|", "-", "*", "![", "<")):
            continue
        text = re.sub(r"^>\s*", "", text)
        text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
        text = text.replace("`", "").replace("**", "").strip()
        if len(text) >= 8:
            description = text[:140]
            break
    return title, description, "\n".join(body_lines).lstrip("\n")


def rewrite_links(body: str, source: Path, root: Path, doc_map: dict[Path, str]) -> str:
    def replace(match: re.Match[str]) -> str:
        label, url = match.group(1), match.group(2).strip()
        if url.startswith(("http://", "https://", "mailto:", "#", "{{<")):
            return match.group(0)
        path, _, fragment = url.partition("#")
        target = (source.parent / path).resolve() if path else source.resolve()
        slug = doc_map.get(target)
        suffix = f"#{fragment}" if fragment else ""
        if slug:
            return f"[{label}]({{{{< relref \"{slug}{suffix}\" >}}}})"
        try:
            repo_path = target.relative_to(root.resolve()).as_posix()
        except ValueError:
            return match.group(0)
        return f"[{label}]({REPO_BLOB}/{repo_path}{suffix})"

    return LINK_RE.sub(replace, body)


def build_site_docs(root: Path) -> list[Path]:
    out = root / "site" / "content" / "docs"
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.md"):
        if old.name != "_index.md":
            old.unlink()

    doc_map = {(root / spec.source).resolve(): f"docs/{spec.slug}" for spec in DOCS}
    written: list[Path] = []
    for spec in DOCS:
        source = root / spec.source
        raw = source.read_text(encoding="utf-8")
        title, description, body = extract_title_description(raw, spec.link_title)
        body = rewrite_links(body, source, root, doc_map)
        safe_title = title.replace('"', '\\"')
        safe_link = spec.link_title.replace('"', '\\"')
        safe_description = description.replace('"', '\\"')
        front = (
            "---\n"
            f'title: "{safe_title}"\n'
            f'linkTitle: "{safe_link}"\n'
            f'description: "{safe_description}"\n'
            f"weight: {spec.weight}\n"
            "---\n\n"
        )
        dest = out / f"{spec.slug}.md"
        dest.write_text(front + body, encoding="utf-8")
        written.append(dest)
    return written


if __name__ == "__main__":
    repo_root = Path(__file__).resolve().parent.parent
    files = build_site_docs(repo_root)
    print(f"Synced {len(files)} documentation pages into site/content/docs/")
