"""Build separate Chinese and English Hugo pages from canonical Markdown."""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re


@dataclass(frozen=True)
class DocSpec:
    source_zh: str
    source_en: str
    slug: str
    weight: int
    link_title_zh: str
    link_title_en: str


DOCS: tuple[DocSpec, ...] = (
    DocSpec("site/translations/zh/architecture.md", "docs/architecture.md", "architecture", 10, "系统架构", "System architecture"),
    DocSpec("site/translations/zh/data-policy.md", "docs/PROJECT-AND-DATA-POLICY.md", "data-policy", 20, "项目用途与数据边界", "Purpose and data policy"),
    DocSpec("site/translations/zh/android.md", "apps/android/README.md", "android", 30, "安卓悬浮窗", "Android overlay"),
    DocSpec("apps/android/docs/point-filter-and-mark-history.md", "site/translations/en/point-filter-and-mark-history.md", "point-filter-and-mark-history", 35, "点位筛选与标记历史", "Point filters and mark history"),
    DocSpec("site/translations/zh/tracker.md", "services/tracker/README.md", "tracker", 40, "截图定位服务", "Screenshot tracker"),
    DocSpec("site/translations/zh/point-api.md", "services/point-api/README.md", "point-api", 50, "本地点位 API", "Local point API"),
    DocSpec("site/translations/zh/userscript.md", "plugins/userscript/README.md", "userscript", 60, "地图用户脚本", "Map userscript"),
    DocSpec("site/translations/zh/build-and-release.md", "docs/build-and-release.md", "build-and-release", 70, "构建与发版", "Build and release"),
)

LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
REPO_BLOB = "https://github.com/armyja/genshin-realtime-location-tracker/blob/main"
KEEP_INDEX = {"_index.md", "_index.en.md"}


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


def page_source(root: Path, relative_path: str, link_title: str, doc_map: dict[Path, str]) -> tuple[str, str, str]:
    source = root / relative_path
    raw = source.read_text(encoding="utf-8")
    title, description, body = extract_title_description(raw, link_title)
    return title, description, rewrite_links(body, source, root, doc_map)


def build_site_docs(root: Path) -> list[Path]:
    out = root / "site" / "content" / "docs"
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.md"):
        if old.name not in KEEP_INDEX:
            old.unlink()

    doc_map: dict[Path, str] = {}
    for spec in DOCS:
        doc_map[(root / spec.source_zh).resolve()] = f"docs/{spec.slug}"
        doc_map[(root / spec.source_en).resolve()] = f"docs/{spec.slug}"

    written: list[Path] = []
    for spec in DOCS:
        for lang, source, link_title in (
            ("zh", spec.source_zh, spec.link_title_zh),
            ("en", spec.source_en, spec.link_title_en),
        ):
            title, description, body = page_source(root, source, link_title, doc_map)
            front = (
                "---\n"
                f"title: {json.dumps(title, ensure_ascii=False)}\n"
                f"linkTitle: {json.dumps(link_title, ensure_ascii=False)}\n"
                f"description: {json.dumps(description, ensure_ascii=False)}\n"
                f"translationKey: {json.dumps(spec.slug)}\n"
                f"weight: {spec.weight}\n"
                "---\n\n"
            )
            dest = out / f"{spec.slug}.{lang}.md"
            dest.write_text(front + body, encoding="utf-8")
            written.append(dest)
    return written


if __name__ == "__main__":
    repo_root = Path(__file__).resolve().parent.parent
    files = build_site_docs(repo_root)
    print(f"Synced {len(files) // 2} Chinese-English documentation pairs into site/content/docs/")
