#!/usr/bin/env python3
"""Run the pinned Muse parser with GETs delegated to the FDE Node process.

One JSON line starts a build. Each request receives one matching JSON reply.
Only the parent owns network access, timeouts, proxy selection and persistence.
This program has no media download, direct-network or standalone HTTP mode.
"""

import importlib.util
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlparse

MAX_LINE_BYTES = 4 * 1024 * 1024
ID = re.compile(r"[0-9]{5,25}\Z")
AUTHOR = re.compile(r"[A-Za-z0-9_]{1,50}\Z")
HOSTS = {"x.com", "cdn.syndication.twimg.com"}


class BridgeError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def emit(value):
    print(json.dumps(value, ensure_ascii=False, separators=(",", ":")), flush=True)


def read_line():
    raw = sys.stdin.buffer.readline(MAX_LINE_BYTES + 1)
    if not raw or len(raw) > MAX_LINE_BYTES or not raw.endswith(b"\n"):
        raise BridgeError("x_protocol", "读取进程的输入不完整或超过限制。")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeError):
        raise BridgeError("x_protocol", "读取进程收到无效的 JSON。")
    if not isinstance(value, dict):
        raise BridgeError("x_protocol", "读取进程需要一个 JSON 对象。")
    return value


def block_network(event, args):
    # Defensive assertion: all three upstream clients are replaced below.
    # This also makes a future vendor transport change fail without egress.
    if event in {"socket.connect", "socket.connect_ex", "socket.getaddrinfo", "socket.bind"}:
        raise BridgeError("x_transport_disabled", "Python 解析器不直接访问网络。")


class Transport:
    def __init__(self):
        self.counter = 0
        self.errors = []
        self.cache = {}
        self.stopped = False
        self.stop_reason = None

    def error(self, host, path, code, status=None):
        item = {"host": host, "path": path, "code": code}
        if status is not None:
            item["status"] = status
        if item not in self.errors:
            self.errors.append(item)

    def get(self, host, path):
        if host not in HOSTS or not isinstance(path, str) or not path.startswith("/") or path.startswith("//"):
            raise BridgeError("x_request_rejected", "解析器请求了未支持的地址。")
        if host == "cdn.syndication.twimg.com":
            valid = re.fullmatch(r"/tweet-result\?id=[0-9]{5,25}&lang=en&token=0", path)
        else:
            valid = re.fullmatch(r"/[A-Za-z0-9_]{1,50}/status/[0-9]{5,25}", path)
        if not valid:
            self.error(host, path[:200], "x_request_rejected")
            raise BridgeError("x_request_rejected", "解析器请求格式无效。")
        key = (host, path)
        if key in self.cache:
            return self.cache[key]
        if self.stopped:
            raise BridgeError(self.stop_reason or "x_cancelled", "本次读取已停止，保留已取得的内容。")
        self.counter += 1
        emit({"type": "request", "id": self.counter, "host": host, "path": path})
        response = read_line()
        if response.get("id") != self.counter:
            raise BridgeError("x_protocol", "读取进程的响应编号不匹配。")
        error = response.get("error")
        if error:
            code = error.get("code", "x_fetch_failed") if isinstance(error, dict) else "x_fetch_failed"
            self.error(host, path, str(code)[:80])
            if code in {"x_request_limit", "x_timeout", "x_cancelled", "x_access_stopped"}:
                self.stopped = True
                self.stop_reason = code
            # Cache failure too: upstream must not refetch a blocked page.
            out = (503, {"content-type": "text/plain"}, b"")
        else:
            status, body = response.get("status"), response.get("body")
            if type(status) is not int or not 100 <= status <= 599 or not isinstance(body, str):
                raise BridgeError("x_protocol", "读取进程的响应字段无效。")
            if status != 200:
                self.error(host, path, "x_source_http", status)
            out = (status, {"content-type": str(response.get("contentType") or "")}, body.encode("utf-8"))
        self.cache[key] = out
        return out


class Client:
    def __init__(self, transport, host):
        self.transport, self.host = transport, host

    def get(self, path, headers=None):
        return self.transport.get(self.host, path)

    def close(self):
        pass


def target_url(value):
    if not isinstance(value, str):
        raise BridgeError("x_invalid_url", "请提供公开 X 帖子的完整链接。")
    try:
        u = urlparse(value)
        match = re.fullmatch(r"/([A-Za-z0-9_]{1,50})/status(?:es)?/([0-9]{5,25})/?", u.path)
        if u.scheme != "https" or u.hostname not in {"x.com", "twitter.com", "www.x.com", "www.twitter.com", "mobile.twitter.com", "mobile.x.com"} or u.port or u.username or u.password or not match:
            raise ValueError()
    except ValueError:
        raise BridgeError("x_invalid_url", "请提供公开 X 帖子的完整 HTTPS 链接；独立 Article 地址需要其发布帖链接。")
    return match.group(2)


def load_parser(transport):
    path = Path(__file__).resolve().parents[1] / "vendor/muse-tan/workspace/custom-connectors/custom.x_thread/bin/x_thread.py"
    spec = importlib.util.spec_from_file_location("fde_muse_x_thread", path)
    parser = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(parser)
    parser.SYND_CLIENT = Client(transport, "cdn.syndication.twimg.com")
    parser.PAGE_CLIENT = Client(transport, "x.com")
    parser.MEDIA_CLIENT = Client(transport, "media-disabled")
    parser.DIRECT_NETWORK = False
    parser.MEDIA_ENABLED = False
    parser.PAGE_ATTEMPTS = 1
    parser.dlog = lambda *_args: None
    # With one attempt, upstream sleeps after an empty page. There is no retry
    # here, so remove that sleep while the parent enforces a total deadline.
    parser.time.sleep = lambda *_args: None
    return parser


def remember_payload(value, records):
    if not isinstance(value, dict):
        return
    post_id = value.get("id_str")
    if not isinstance(post_id, str) or not ID.fullmatch(post_id):
        return
    records[post_id] = value
    # Store the one embedded quote as evidence even if its later GET fails.
    quote = value.get("quoted_tweet")
    if isinstance(quote, dict):
        qid = quote.get("id_str")
        if isinstance(qid, str) and ID.fullmatch(qid) and qid != post_id:
            records.setdefault(qid, quote)


def checked_syndication(parser, transport, records):
    original = parser.SYND

    class Checked:
        def fetch(self, post_id):
            if not isinstance(post_id, str) or not ID.fullmatch(post_id):
                transport.error("cdn.syndication.twimg.com", "/tweet-result", "x_invalid_post_id")
                return None
            result = original.fetch(post_id)
            if isinstance(result, dict) and "__status" not in result:
                if result.get("id_str") != post_id:
                    transport.error("cdn.syndication.twimg.com", "/tweet-result?id=" + post_id, "x_id_mismatch")
                    return None
                if not isinstance(result.get("text", ""), str):
                    transport.error("cdn.syndication.twimg.com", "/tweet-result?id=" + post_id, "x_invalid_payload")
                    return None
                remember_payload(result, records)
            return result

    parser.SYND = Checked()


def single_post(parser, start_id):
    payload = parser.SYND.fetch(start_id)
    if not payload or "__status" in payload:
        raise LookupError("start post unavailable")
    post = parser.to_tweet(payload)
    thread = parser.Thread(start_id)
    thread.posts = [post]
    thread.start_page_ok = None  # Not requested for a plain, single post.
    if post["is_note"] or post["is_article"]:
        html = parser.fetch_page(start_id, post["author"])
        thread.start_page_ok = bool(html)
        full = parser.article_full_text(html, post["article_title"], post["article_preview"]) if post["is_article"] else parser.note_full_text(html, post["text"])
        if full:
            post["full_text"] = full
            post["links"].extend(parser.links_from_html(html))
        else:
            thread.uncompleted_longform = 1
    return thread


def enrich(result, records, transport, mode):
    unsupported = []
    incomplete = []
    for section in ("posts", "ancestors", "replies", "quoted"):
        for post in result[section]:
            if not isinstance(post.get("id"), str) or not ID.fullmatch(post["id"]):
                raise BridgeError("x_invalid_payload", "公开返回中有无效的帖子编号。")
            original = records.get(post["id"], {})
            photos = []
            for item in original.get("mediaDetails") or []:
                if not isinstance(item, dict):
                    continue
                kind = item.get("type")
                if kind != "photo":
                    unsupported.append({"postId": post["id"], "type": kind if kind in {"video", "animated_gif"} else "unknown", "state": "unsupported"})
                    continue
                info = item.get("original_info") or {}
                photos.append({"type": "photo", "postId": post["id"], "url": item.get("media_url_https"), "width": info.get("width"), "height": info.get("height"), "alt": item.get("ext_alt_text") or item.get("alt_text") or None, "state": "not_requested"})
            post["media"] = photos
            post["favorite_count"] = original.get("favorite_count") if type(original.get("favorite_count")) is int and original["favorite_count"] >= 0 else None
            post["is_note"] = "note_tweet" in original
            post["is_article"] = bool(original.get("article"))
            post.setdefault("note_completed", False)
            if (post["is_note"] or post["is_article"]) and not post["note_completed"]:
                incomplete.append(post["id"])
            post["content_complete"] = bool(post.get("text")) and post["id"] not in incomplete
            # Upstream can contain '?' in an unavailable author. Keep that
            # label for honesty and use the ID-only canonical post URL.
            author = post.get("author", "")
            if not isinstance(author, str) or not AUTHOR.fullmatch(author):
                post["url"] = "https://x.com/i/status/" + post["id"]
    result["mode"] = mode
    result["unsupported_media"] = unsupported
    result["diagnostics"].update({"network_errors": transport.errors, "request_count": transport.counter, "request_limit_reached": transport.stop_reason == "x_request_limit", "stop_reason": transport.stop_reason, "thread_completeness": "unknown" if mode == "thread" else "not_requested", "incomplete_post_ids": list(dict.fromkeys(incomplete)), "page_requested": any(host == "x.com" for host, _path in transport.cache)})
    result["limitations"] = ["仅根据公开返回组装；串文和回复可能不全，chain_ok 不代表完整。"] if mode == "thread" else ["本次只读指定帖子，未展开串文、引用正文或回复。"]
    if incomplete:
        result["limitations"].append("部分 Note / Article（含引用或上下文）未取得完整正文。")
    if any(p["is_article"] for section in ("posts", "ancestors", "replies", "quoted") for p in result[section]):
        result["limitations"].append("Article 保留可解析的文字与代码；复杂排版、内嵌图片及代码原始位置可能缺失。")
    if unsupported:
        result["limitations"].append("视频和 GIF 内容未提取。")
    if transport.errors:
        result["limitations"].append("部分公开请求失败或到达本次读取限制，请查看诊断并核对原帖。")
    result["limitations"].append("图片仅列出附件信息；由工作台按需下载，不进行 OCR。")
    return result


def main():
    sys.dont_write_bytecode = True
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="strict")
    initial = read_line()
    start_id = target_url(initial.get("url"))
    mode = initial.get("mode", "thread")
    if mode not in {"post", "thread"}:
        raise BridgeError("x_invalid_mode", "读取模式无效。")
    transport, records = Transport(), {}
    sys.addaudithook(block_network)
    parser = load_parser(transport)
    checked_syndication(parser, transport, records)
    try:
        thread = parser.build(start_id) if mode == "thread" else single_post(parser, start_id)
    except LookupError:
        emit({"type": "error", "code": "x_unavailable", "message": "此公开接口未取得指定帖子，可能是访问限制、内容不可用或接口变化。", "diagnostics": {"network_errors": transport.errors, "request_count": transport.counter}})
        return 3
    result = enrich(parser.to_json(thread), records, transport, mode)
    emit({"type": "result", "data": result})
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BridgeError as error:
        emit({"type": "error", "code": error.code, "message": str(error)})
        sys.exit(2)
    except Exception:
        # Never dump page content, environment or a traceback into app logs.
        emit({"type": "error", "code": "x_parse_failed", "message": "公开返回内容无法解析；请保留链接并手动核对。"})
        sys.exit(4)
