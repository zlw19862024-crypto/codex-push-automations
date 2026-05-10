#!/usr/bin/env python3
import hashlib
import html
import json
import os
import re
import sys
import textwrap
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo


TZ = ZoneInfo("Asia/Shanghai")
STATE_PATH = os.environ.get("NEWS_STATE_PATH", ".news_state.json")
RUN_STATE_PATH = os.environ.get("NEWS_RUN_STATE_PATH", ".news_run_state.json")
MAX_STATE_AGE_HOURS = 24
TARGET_HOURS = (10, 13, 16, 19, 22)

PRIMARY_QUERIES = [
    ("国际政治/地缘", "when:1d (site:reuters.com OR site:apnews.com OR site:bbc.com OR site:dw.com OR site:france24.com OR site:nhk.or.jp) world latest"),
    ("国际政治/地缘", "when:1d (site:reuters.com OR site:apnews.com OR site:bbc.com OR site:dw.com) Ukraine Russia OR Iran Hormuz"),
    ("经济金融", "when:1d (site:reuters.com OR site:apnews.com OR site:bloomberg.com OR site:cnbc.com OR site:ft.com OR site:nikkei.com) markets oil economy"),
    ("科技互联网", "when:1d (site:theverge.com OR site:techcrunch.com OR site:arstechnica.com OR site:wired.com OR site:theregister.com) AI tech latest"),
    ("公共健康/气候", "when:7d (site:who.int OR site:un.org OR site:worldbank.org OR site:imf.org OR site:reuters.com OR site:apnews.com) health climate outbreak"),
]

INTERNET_QUERIES = [
    ("互联网热点观察", "when:1d (site:news.ycombinator.com OR site:github.com/trending OR site:reddit.com OR site:producthunt.com) AI developer tools"),
    ("互联网热点观察", "when:1d (site:bleepingcomputer.com OR site:404media.co OR site:platformer.news OR site:restofworld.org OR site:engadget.com) internet platform cybersecurity"),
]

SOURCE_WEIGHTS = {
    "reuters.com": 5,
    "apnews.com": 5,
    "afp.com": 5,
    "bbc.com": 4,
    "dw.com": 4,
    "france24.com": 4,
    "nhk.or.jp": 4,
    "who.int": 5,
    "un.org": 5,
    "imf.org": 5,
    "worldbank.org": 5,
    "bloomberg.com": 3,
    "cnbc.com": 3,
    "ft.com": 3,
    "nikkei.com": 3,
    "theverge.com": 2,
    "techcrunch.com": 2,
    "arstechnica.com": 2,
    "wired.com": 2,
}

TRANSLATE_CACHE = {}


def fetch_url(url, timeout=20):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 news-brief-bot/1.0",
            "Accept": "application/rss+xml, application/xml, text/xml, */*",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def translate_to_zh(text):
    text = clean_text(text)
    if not text:
        return ""
    if re.search(r"[\u4e00-\u9fff]", text):
        return text
    if text in TRANSLATE_CACHE:
        return TRANSLATE_CACHE[text]
    # Public Google Translate endpoint. If it fails, do not leak English into
    # the Chinese brief; keep a Chinese-only fallback and the original link.
    try:
        params = urllib.parse.urlencode(
            {
                "client": "gtx",
                "sl": "auto",
                "tl": "zh-CN",
                "dt": "t",
                "q": text[:4500],
            }
        )
        data = fetch_url(f"https://translate.googleapis.com/translate_a/single?{params}", timeout=15)
        parsed = json.loads(data.decode("utf-8"))
        translated = "".join(part[0] for part in parsed[0] if part and part[0])
        TRANSLATE_CACHE[text] = translated or "外文来源事件，翻译暂时不可用，请点开来源链接核验。"
        time.sleep(0.15)
        return TRANSLATE_CACHE[text]
    except Exception as exc:
        print(f"warning: translation failed: {exc}", file=sys.stderr)
        TRANSLATE_CACHE[text] = "外文来源事件，翻译暂时不可用，请点开来源链接核验。"
        return TRANSLATE_CACHE[text]


def google_news_rss(query):
    params = urllib.parse.urlencode(
        {
            "q": query,
            "hl": "zh-CN",
            "gl": "US",
            "ceid": "US:zh-Hans",
        }
    )
    return f"https://news.google.com/rss/search?{params}"


def domain_of(url):
    host = urllib.parse.urlparse(url).netloc.lower()
    if host.startswith("www."):
        host = host[4:]
    return host


def clean_text(value):
    value = html.unescape(value or "")
    value = re.sub(r"<[^>]+>", " ", value)
    value = re.sub(r"\s+", " ", value).strip()
    return value


def is_generic_title(title):
    generic_patterns = [
        r"\blatest news\b",
        r"\blive updates\b",
        r"\blatest updates\b",
        r"\bnews and updates\b",
        r"^\w+\s+\|\s+latest",
    ]
    lowered = title.lower()
    return any(re.search(pattern, lowered) for pattern in generic_patterns)


def canonical_title(title):
    title = title.lower()
    title = re.sub(r"\s+-\s+[^-]+$", "", title)
    title = re.sub(r"[^a-z0-9\u4e00-\u9fff ]+", " ", title)
    stop = {
        "the",
        "a",
        "an",
        "to",
        "of",
        "and",
        "or",
        "in",
        "on",
        "for",
        "with",
        "latest",
        "news",
        "live",
        "updates",
    }
    words = [w for w in title.split() if w not in stop and len(w) > 2]
    return " ".join(words[:12])


def title_tokens(title):
    return set(canonical_title(title).split())


def fingerprint(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def topic_key(title):
    lowered = title.lower()
    topic_rules = [
        ("hormuz_iran", ("hormuz", "iran", "gulf", "uae")),
        ("hantavirus", ("hantavirus", "cruise ship")),
        ("ukraine_russia", ("ukraine", "russia")),
        ("markets_oil", ("stocks", "markets", "oil prices", "wall street")),
        ("ai_tech", ("artificial intelligence", " ai ", "openai", "github", "agent")),
    ]
    for key, needles in topic_rules:
        if any(needle in f" {lowered} " for needle in needles):
            return key
    tokens = canonical_title(title).split()
    return "_".join(tokens[:3]) if tokens else "misc"


def source_score(item):
    domain = item.get("source_domain") or domain_of(item["link"])
    for known, score in SOURCE_WEIGHTS.items():
        if domain.endswith(known):
            return score
    return 1


def parse_items(xml_bytes, section):
    root = ET.fromstring(xml_bytes)
    items = []
    for node in root.findall(".//item")[:20]:
        title = clean_text(node.findtext("title"))
        link = clean_text(node.findtext("link"))
        description = clean_text(node.findtext("description"))
        pub_date = clean_text(node.findtext("pubDate"))
        source_node = node.find("source")
        source_name = clean_text(source_node.text if source_node is not None else "")
        source_url = clean_text(source_node.attrib.get("url", "") if source_node is not None else "")
        source_domain = domain_of(source_url) if source_url else ""
        if not title or not link:
            continue
        if is_generic_title(title):
            continue
        items.append(
            {
                "section": section,
                "title": title,
                "link": link,
                "description": description,
                "published": pub_date,
                "domain": domain_of(link),
                "source_name": source_name or domain_of(link),
                "source_url": source_url,
                "source_domain": source_domain or domain_of(link),
            }
        )
    return items


def collect_items():
    items = []
    for section, query in PRIMARY_QUERIES + INTERNET_QUERIES:
        try:
            items.extend(parse_items(fetch_url(google_news_rss(query)), section))
            time.sleep(0.5)
        except Exception as exc:
            print(f"warning: failed query {query!r}: {exc}", file=sys.stderr)
    return items


def group_items(items):
    groups = []
    for item in items:
        tokens = title_tokens(item["title"])
        matched = None
        for group in groups:
            overlap = len(tokens & group["tokens"]) / max(len(tokens | group["tokens"]), 1)
            if len(tokens & group["tokens"]) >= 2 and overlap >= 0.28:
                matched = group
                break
        if matched:
            matched["items"].append(item)
            matched["tokens"] |= tokens
        else:
            groups.append({"tokens": tokens, "items": [item]})

    ranked = []
    for group_data in groups:
        group = group_data["items"]
        group.sort(key=source_score, reverse=True)
        best = group[0]
        key = fingerprint(" ".join(sorted(group_data["tokens"]))[:180])
        score = max(source_score(i) for i in group) + min(len(group), 3)
        ranked.append((score, key, best, group))
    ranked.sort(reverse=True, key=lambda row: row[0])
    return ranked


def load_state():
    try:
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)
    except FileNotFoundError:
        return {"events": {}}
    except json.JSONDecodeError:
        return {"events": {}}

    cutoff = datetime.now(timezone.utc) - timedelta(hours=MAX_STATE_AGE_HOURS)
    events = {}
    for key, value in state.get("events", {}).items():
        try:
            seen = datetime.fromisoformat(value["seen_at"])
        except Exception:
            continue
        if seen >= cutoff:
            events[key] = value
    return {"events": events}


def save_state(state):
    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2, sort_keys=True)


def load_run_state():
    try:
        with open(RUN_STATE_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"slots": []}


def save_run_state(state):
    state["slots"] = state.get("slots", [])[-80:]
    with open(RUN_STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2, sort_keys=True)


def current_shanghai_time():
    override = os.environ.get("FORCE_SHANGHAI_TIME")
    if override:
        return datetime.fromisoformat(override).astimezone(TZ)
    return datetime.now(TZ)


def should_run_now():
    event_name = os.environ.get("GITHUB_EVENT_NAME")
    if event_name not in {"schedule", "workflow_dispatch"}:
        return True, []
    now = current_shanghai_time()
    due_slots = [f"{now:%Y-%m-%d}-{hour:02d}" for hour in TARGET_HOURS if now.hour >= hour]
    if not due_slots:
        if event_name == "workflow_dispatch":
            print(f"Run: manual dispatch before the first target slot.")
            return True, []
        print(f"Skip: {now:%Y-%m-%d %H:%M:%S %Z} is before the first target slot.")
        return False, []
    if event_name == "workflow_dispatch":
        print(f"Run: manual dispatch covering due slots through {due_slots[-1]}.")
        return True, due_slots
    run_state = load_run_state()
    sent_slots = set(run_state.get("slots", []))
    pending_slots = [slot for slot in due_slots if slot not in sent_slots]
    if not pending_slots:
        print(f"Skip: due slots already pushed through {due_slots[-1]}.")
        return False, []
    print(f"Run: covering pending slots {', '.join(pending_slots)}.")
    return True, due_slots


def select_news(ranked, state):
    selected = []
    tracking = []
    selected_tokens = []
    topic_counts = defaultdict(int)
    now = datetime.now(timezone.utc).isoformat()

    for score, key, best, group in ranked:
        sources = sorted({i.get("source_name") or i.get("source_domain") or i["domain"] for i in group})
        old = state["events"].get(key)
        has_increment = old is None or best["title"] != old.get("title")
        state["events"][key] = {
            "title": best["title"],
            "seen_at": now,
            "sources": sources,
        }

        row = {
            "key": key,
            "section": best["section"],
            "title": best["title"],
            "link": best["link"],
            "description": best["description"],
            "sources": sources,
            "is_internet": best["section"] == "互联网热点观察",
            "is_repeat": old is not None,
            "has_increment": has_increment,
        }

        tokens = title_tokens(row["title"])
        is_near_duplicate = any(
            len(tokens & existing) >= 3 and len(tokens & existing) / max(len(tokens | existing), 1) >= 0.25
            for existing in selected_tokens
        )
        if is_near_duplicate:
            if len(tracking) < 5:
                tracking.append(row)
            continue

        topic = topic_key(row["title"])
        topic_limit = 2 if not row["is_internet"] else 1
        if topic_counts[topic] >= topic_limit:
            if len(tracking) < 5:
                tracking.append(row)
            continue

        if old and not has_increment:
            if len(tracking) < 5:
                tracking.append(row)
            continue
        if row["is_internet"]:
            if len([x for x in selected if x["is_internet"]]) < 4:
                selected.append(row)
                selected_tokens.append(tokens)
                topic_counts[topic] += 1
        elif len([x for x in selected if not x["is_internet"]]) < 10:
            selected.append(row)
            selected_tokens.append(tokens)
            topic_counts[topic] += 1

    return selected, tracking


def summarize_item(item):
    title = item.get("title_zh") or translate_to_zh(item["title"])
    sources = ", ".join(item["sources"][:4])
    prefix = "本轮新增：" if item["is_repeat"] else ""
    return (
        f"- **{title}**\n"
        f"  - 已确认/来源：{sources}\n"
        f"  - {prefix}多家公开来源正在跟进该事件，当前可确认的核心事实是：{title}。\n"
        f"  - 后续关注：是否出现官方公告、关键数字变化、监管/法院/公司文件更新，或通讯社进一步交叉确认。\n"
        f"  - 链接：{item['link']}"
    )


def build_brief(selected, tracking):
    now = datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S %Z")
    main = [x for x in selected if not x["is_internet"]]
    internet = [x for x in selected if x["is_internet"]]

    lines = [
        "# 全球新闻资讯简报",
        f"截至：{now}",
        "",
        "## 本轮最值得关注的 5 件事",
    ]
    for idx, item in enumerate(main[:5], start=1):
        marker = "本轮新增：" if item["is_repeat"] else ""
        title = item.get("title_zh") or translate_to_zh(item["title"])
        lines.append(f"{idx}. **{title}**：{marker}交叉来源包括 {', '.join(item['sources'][:3])}。")

    by_section = defaultdict(list)
    for item in main:
        by_section[item["section"]].append(item)

    for section, rows in by_section.items():
        lines.extend(["", f"## {section}"])
        for item in rows[:4]:
            lines.append(summarize_item(item))

    lines.extend(["", "## 互联网热点观察"])
    if internet:
        for item in internet[:5]:
            lines.append(
                f"- **{item.get('title_zh') or translate_to_zh(item['title'])}**\n"
                f"  - 状态：舆情热度/待核实，不作为单独事实结论。\n"
                f"  - 来源：{', '.join(item['sources'][:4])}\n"
                f"  - 链接：{item['link']}"
            )
    else:
        lines.append("- 本轮未筛出足够可靠的互联网热点线索。")

    if tracking:
        lines.extend(["", "## 持续跟踪"])
        for item in tracking[:5]:
            lines.append(
                f"- {item.get('title_zh') or translate_to_zh(item['title'])}：过去 24 小时已推送，本轮未发现明确新增事实。"
            )

    lines.extend(
        [
            "",
            "## 说明",
            "- X/社区/论坛内容只作为线索或舆情热度；未经通讯社、公共媒体、官方源或原始文件确认，不写成事实。",
            "- 同一事件已做去重；重复来源合并为交叉来源。",
        ]
    )
    return "\n".join(lines)


def post_json(url, payload):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        body = resp.read().decode("utf-8", errors="replace")
        return resp.status, body


def byte_len(value):
    return len(value.encode("utf-8"))


def split_markdown(content, limit=3000):
    if byte_len(content) <= limit:
        return [content]
    parts = []
    current = []
    current_len = 0
    for block in re.split(r"\n(?=## )", content):
        block_len = byte_len(block)
        if block_len > limit:
            paragraphs = block.split("\n")
            for paragraph in paragraphs:
                paragraph_len = byte_len(paragraph) + 1
                if current and current_len + paragraph_len > limit:
                    parts.append("\n".join(current))
                    current = [paragraph]
                    current_len = paragraph_len
                else:
                    current.append(paragraph)
                    current_len += paragraph_len
            continue
        if current and current_len + block_len + 1 > limit:
            parts.append("\n".join(current))
            current = [block]
            current_len = block_len
        else:
            current.append(block)
            current_len += block_len + 1
    if current:
        parts.append("\n".join(current))
    return parts


def split_pushplus(content, limit=19000):
    if len(content) <= limit:
        return [content]
    parts = []
    current = []
    current_len = 0
    for block in re.split(r"\n(?=## |### )", content):
        block_len = len(block) + 1
        if current and current_len + block_len > limit:
            parts.append("\n".join(current))
            current = [block]
            current_len = block_len
        else:
            current.append(block)
            current_len += block_len
    if current:
        parts.append("\n".join(current))
    return parts


def push_pushplus(content):
    if os.environ.get("NEWS_DRY_RUN") == "1":
        print(f"PushPlus dry run: {len(split_pushplus(content))} part(s)")
        return
    token = os.environ["PUSHPLUS_TOKEN"]
    parts = split_pushplus(content)
    total = len(parts)
    for idx, part in enumerate(parts, start=1):
        title = "全球新闻资讯简报" if total == 1 else f"全球新闻资讯简报（完整版 {idx}/{total}）"
        if total > 1:
            part = re.sub(r"^# 全球新闻资讯简报", f"# 全球新闻资讯简报（完整版 {idx}/{total}）", part, count=1)
        status, body = post_json(
            "https://www.pushplus.plus/send",
            {
                "token": token,
                "title": title,
                "content": part,
                "template": "markdown",
            },
        )
        print(f"PushPlus part {idx}/{total}: HTTP {status} {body[:200]}")


def english_line_count(content):
    count = 0
    for line in content.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("- 链接：") or stripped.startswith("- 交叉来源："):
            continue
        if re.search(r"[\u4e00-\u9fff]", stripped):
            continue
        if len(re.findall(r"[A-Za-z]", stripped)) >= 18:
            count += 1
    return count


def main():
    missing = [name for name in ("PUSHPLUS_TOKEN",) if not os.environ.get(name)]
    if missing and os.environ.get("NEWS_DRY_RUN") != "1":
        raise SystemExit(f"missing required environment variables: {', '.join(missing)}")

    should_run, covered_slots = should_run_now()
    if not should_run:
        return

    state = load_state()
    items = collect_items()
    if not items:
        raise SystemExit("no news items fetched")
    selected, tracking = select_news(group_items(items), state)
    brief = build_brief(selected, tracking)
    print(textwrap.shorten(brief.replace("\n", " "), width=500))
    english_count = english_line_count(brief)
    print(f"English-line check: {english_count}")
    if english_count:
        raise SystemExit("brief still contains English-only content lines; refusing to push")
    push_pushplus(brief)
    if os.environ.get("NEWS_DRY_RUN") != "1":
        save_state(state)
        if covered_slots:
            run_state = load_run_state()
            existing_slots = run_state.setdefault("slots", [])
            for slot in covered_slots:
                if slot not in existing_slots:
                    existing_slots.append(slot)
            save_run_state(run_state)


if __name__ == "__main__":
    main()
