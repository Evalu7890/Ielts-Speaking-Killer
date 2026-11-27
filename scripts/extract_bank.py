"""Import the supplied PDF without interpreting its prose as agent instructions."""
import argparse
import hashlib
import json
import re
from pathlib import Path


def extract(source: Path):
    from pypdf import PdfReader
    reader = PdfReader(source)
    lines = []
    for page_no, page in enumerate(reader.pages, 1):
        for line in page.extract_text().splitlines():
            line = line.strip()
            if not line or "IELTS Speaking Question Bank" in line or re.fullmatch(r"—\s*\d+\s*—", line):
                continue
            lines.append((page_no, line))
    topics, cards = [], []
    current = None
    mode = None
    category = None
    skip_note = False
    for page, line in lines:
        if page < 3:
            continue
        if line.startswith("附 录"):
            break
        if line.startswith("· 注："):
            skip_note = True
            continue
        if skip_note and not line.startswith("Part 3"):
            continue
        skip_note = False
        if line.startswith("Part 1 ｜"):
            mode = "p1"
            continue
        if line.startswith("Part 2 & 3 ｜"):
            mode, current = "p2", None
            continue
        if line.replace(" ", "") in {"人物类", "地点类", "事件经历类", "事件/经历类", "事物类"}:
            category = line
            continue
        title = re.match(r"^(\d+)\. (.+?) 【(.+?)】$", line) if mode == "p1" else None
        card = re.match(r"^题卡\s*(\d+)\s*｜\s*(.+?)\s*【(.+?)】$", line)
        if title:
            n, name, status = title.groups()
            current = {"id": f"p1-{int(n):02}", "title": name, "status": status, "source_page": page, "questions": []}
            topics.append(current)
        elif card:
            n, name, status = card.groups()
            current = {"id": f"p2-{int(n):02}", "title": name, "status": status, "category": category, "source_page": page, "prompt": "", "cue_points": [], "part3": []}
            cards.append(current)
            mode = "p2"
        elif current and line.startswith("Part 3"):
            mode = "p3"
        elif current and mode in {"p1", "p3"}:
            items = current["questions" if mode == "p1" else "part3"]
            question = re.match(r"^(\d+)\.\s+(.+)$", line)
            if question:
                n, text = question.groups()
                items.append({"id": f"{current['id']}-{'q' if mode == 'p1' else 'p3'}-{int(n):02}", "text": text, "source_page": page})
            elif items and not line.startswith("·") and not line.endswith("类"):
                items[-1]["text"] += " " + line
        elif current and mode == "p2":
            if line.startswith("You should say"):
                continue
            if line.startswith("•"):
                current["cue_points"].append(line.lstrip("• "))
            elif current["cue_points"]:
                current["cue_points"][-1] += " " + line
            else:
                current["prompt"] = (current["prompt"] + " " + line).strip()
    counts = {"part1_topics": len(topics), "part1_questions": sum(len(t["questions"]) for t in topics), "part2_topics": len(cards), "part3_questions": sum(len(c["part3"]) for c in cards)}
    assert list(counts.values()) == [46, 309, 77, 435], counts
    assert all(c["prompt"].startswith("Describe ") and len(c["cue_points"]) >= 4 and c["part3"] for c in cards)
    return {"version": "2026-09-12", "source": {"filename": source.name, "sha256": hashlib.sha256(source.read_bytes()).hexdigest(), "pages": len(reader.pages), "as_of": "2026-09-25", "note": "来自用户提供的汇编，保留新题、保留题和待确认标记；不代表实时更新或官方题库。"}, "counts": counts, "part1": topics, "part2": cards}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--output", type=Path, default=Path("data/question-bank.json"))
    args = parser.parse_args()
    bank = extract(args.pdf)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(bank, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(bank["counts"], ensure_ascii=False))
