"""
Slack formatting utilities: labels, sections, truncation, posting, and Ollama checks.

Configuration (environment variables):
  SLACK_WEBHOOK_URL  - Slack incoming webhook URL (required unless --dry-run). Create one in a Slack app
                       ("Incoming Webhooks") — the webhook is bound to the channel picked when creating it.
  SLACK_CHANNEL      - optional channel override (e.g. "#e2e-nightly"); only honoured by legacy webhooks,
                       app webhooks always post to their own channel.
  OLLAMA_URL         - Ollama endpoint for --ai (default: http://localhost:11434)
  OLLAMA_MODEL       - Ollama model for --ai (default: gemma4)
"""

import os
import sys
import json
import requests

SLACK_WEBHOOK_URL = os.environ.get("SLACK_WEBHOOK_URL", "")
SLACK_CHANNEL = os.environ.get("SLACK_CHANNEL", "")
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://localhost:11434")
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "gemma4")

SLACK_SECTION_TEXT_LIMIT = 3000
SLACK_MAX_BLOCKS = 50


def test_label(test_key: str, info: dict) -> str:
    file_name = info.get("file", "")
    line = info.get("line")
    file_ref = f"{file_name}:{line}" if line else file_name
    tid = ""
    for tag in info.get("tags", []):
        if tag.startswith("@tid:"):
            tid = f" [{tag[1:]}]"
            break
    describes = info.get("describes", [])
    test_title = test_key.split(" (")[0] if " (" in test_key else test_key
    if describes:
        return f"({file_ref}){tid} {' > '.join(describes)} — {test_title}"
    return f"({file_ref}){tid} {test_title}"


def flush_section(blocks: list, lines: list[str]):
    if lines:
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": "\n".join(lines)}})


def truncate_blocks(blocks: list[dict]) -> list[dict]:
    truncated = []
    for block in blocks[:SLACK_MAX_BLOCKS]:
        if block.get("type") == "section" and "text" in block:
            text = block["text"].get("text", "")
            if len(text) > SLACK_SECTION_TEXT_LIMIT:
                text = text[: SLACK_SECTION_TEXT_LIMIT - 1] + "…"
                block = {**block, "text": {**block["text"], "text": text}}
        truncated.append(block)
    return truncated


def post_to_slack(payload: dict, dry_run: bool = False):
    payload = {**payload, "blocks": truncate_blocks(payload.get("blocks", []))}
    if SLACK_CHANNEL:
        payload["channel"] = SLACK_CHANNEL
    if dry_run:
        print("=== DRY RUN: would post this to Slack ===")
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return
    resp = requests.post(SLACK_WEBHOOK_URL, json=payload, timeout=30)
    if not resp.ok:
        print(f"ERROR: Slack responded {resp.status_code}: {resp.text}", file=sys.stderr)
    resp.raise_for_status()


def check_ollama_available() -> bool:
    try:
        resp = requests.get(f"{OLLAMA_URL}/api/tags", timeout=5)
        resp.raise_for_status()
        models = resp.json().get("models", [])
        available = [m["name"].split(":")[0] for m in models]
        model_base = OLLAMA_MODEL.split(":")[0]
        if model_base not in available:
            print(f"WARNING: model '{OLLAMA_MODEL}' not found in Ollama "
                  f"(available: {', '.join(available) or 'none'}) — falling back to standard mode",
                  file=sys.stderr)
            return False
        ps_resp = requests.get(f"{OLLAMA_URL}/api/ps", timeout=5)
        running = [m["name"].split(":")[0] for m in ps_resp.json().get("models", [])] if ps_resp.ok else []
        if model_base not in running:
            print(f"NOTE: model '{OLLAMA_MODEL}' is not loaded yet — first request may take a while to start",
                  file=sys.stderr)
        return True
    except Exception:
        print(f"WARNING: Ollama is not reachable at {OLLAMA_URL} — falling back to standard mode",
              file=sys.stderr)
        return False


def call_ollama(prompt: str, timeout: int = 300) -> dict | None:
    try:
        resp = requests.post(
            f"{OLLAMA_URL}/api/chat",
            json={
                "model": OLLAMA_MODEL,
                "messages": [{"role": "user", "content": prompt}],
                "format": "json",
                "stream": False,
            },
            timeout=timeout,
        )
        resp.raise_for_status()
        content = resp.json()["message"]["content"]
        return json.loads(content)
    except Exception as exc:
        print(f"WARNING: Ollama call failed ({exc}), falling back to standard output",
              file=sys.stderr)
        return None
