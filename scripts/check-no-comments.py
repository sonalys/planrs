#!/usr/bin/env python3
from concurrent.futures import ProcessPoolExecutor
import io
import os
import re
import subprocess
import sys
import tokenize

SKIP_PREFIXES = (
    ".git/",
    ".worktrees/",
    "target/",
    "fixtures/",
    "web/node_modules/",
    "web/dist/",
    "web/src/wasm/",
    "web/patches/",
    "web/storybook-static/",
    "mobile/node_modules/",
    "mobile/android/gradlew",
    "mobile/android/app/src/main/assets/",
    "plugins/index/",
    "plugins/fixture/dist/",
    "plugins/fixture-background/dist/",
    "themes/index/",
    "repository/",
)

JS_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"}
SVELTE_MODULE_EXTS = (
    ".svelte.ts",
    ".svelte.js",
    ".svelte.mts",
    ".svelte.cts",
    ".svelte.mjs",
    ".svelte.cjs",
)
SVELTE_IGNORE_RE = re.compile(
    r"^svelte-ignore\s+[a-z][a-z0-9_]*(?:\s*,\s*[a-z][a-z0-9_]*)*$"
)


def is_svelte_ignore(inner):
    return bool(SVELTE_IGNORE_RE.match(inner.strip()))
REGEX_PREV_KEYWORDS = {
    "return",
    "case",
    "throw",
    "in",
    "instanceof",
    "of",
    "typeof",
    "void",
    "delete",
    "new",
    "yield",
    "await",
    "else",
    "do",
    "export",
    "default",
}
COND_KEYWORDS = {"if", "while", "for", "with"}
REGEX_PREV_PUNCT = {
    "",
    "(",
    "[",
    "{",
    ",",
    "=",
    ":",
    ";",
    "!",
    "&",
    "|",
    "?",
    "+",
    "-",
    "*",
    "%",
    "^",
    "~",
    "<",
    ">",
    "=>",
    "...",
}


def line_col_of(src, pos, base_line=1, base_col=1):
    nl_count = src.count("\n", 0, pos)
    if nl_count == 0:
        return base_line, base_col + pos
    last_nl = src.rfind("\n", 0, pos)
    return base_line + nl_count, pos - last_nl


def preview(text):
    line = text.splitlines()[0] if text else ""
    line = line.strip()
    return line[:80] + ("..." if len(line) > 80 else "")


def scan_rust(src):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        if c in ("r", "b", "c") and (i == 0 or not (src[i - 1].isalnum() or src[i - 1] == "_")):
            j = i
            if c in ("b", "c") and j + 1 < n and src[j + 1] == "r":
                j += 1
            if src[j] == "r":
                k = j + 1
                while k < n and src[k] == "#":
                    k += 1
                if k < n and src[k] == '"':
                    hashes = k - (j + 1)
                    end_seq = '"' + ("#" * hashes)
                    end = src.find(end_seq, k + 1)
                    if end == -1:
                        break
                    i = end + len(end_seq)
                    continue
        if c == '"' or (
            c in ("b", "c")
            and i + 1 < n
            and src[i + 1] == '"'
            and (i == 0 or not (src[i - 1].isalnum() or src[i - 1] == "_"))
        ):
            if c != '"':
                i += 1
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if c == "'" or (
            c == "b"
            and i + 1 < n
            and src[i + 1] == "'"
            and (i == 0 or not (src[i - 1].isalnum() or src[i - 1] == "_"))
        ):
            j = i + (2 if c == "b" else 1)
            if j < n and src[j] == "\\":
                k = j + 2
                while k < n and src[k] != "'" and k - j < 14:
                    k += 1
                if k < n and src[k] == "'":
                    i = k + 1
                    continue
            elif j + 1 < n and src[j + 1] == "'":
                i = j + 2
                continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            line, col = line_col_of(src, i)
            findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            start = i
            depth = 1
            i += 2
            while i < n and depth > 0:
                if src[i] == "/" and i + 1 < n and src[i + 1] == "*":
                    depth += 1
                    i += 2
                elif src[i] == "*" and i + 1 < n and src[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            line, col = line_col_of(src, start)
            findings.append((line, col, preview(src[start:i])))
            continue
        i += 1
    return findings


def scan_js(
    src,
    base_line=1,
    base_col=1,
    allow_shebang=False,
    allow_svelte_ignore=False,
):
    findings = []
    i = 0
    n = len(src)
    if allow_shebang and src.startswith("#!"):
        nl = src.find("\n")
        i = n if nl == -1 else nl + 1

    tpl_stack = []
    paren_stack = []
    prev_kind = "punct"
    prev_val = ""
    prev_closed_cond = False

    def can_start_regex():
        if prev_kind == "keyword" and prev_val in REGEX_PREV_KEYWORDS:
            return True
        if prev_kind == "punct" and prev_val in REGEX_PREV_PUNCT:
            return True
        if prev_kind == "punct" and prev_val == ")" and prev_closed_cond:
            return True
        return False

    while i < n:
        c = src[i]
        if c.isspace():
            i += 1
            continue
        if c in ('"', "'"):
            q = c
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == q:
                    i += 1
                    break
                else:
                    i += 1
            prev_kind, prev_val, prev_closed_cond = "lit", q, False
            continue
        if c == "`":
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == "`":
                    i += 1
                    prev_kind, prev_val, prev_closed_cond = "lit", "`", False
                    break
                elif src[i] == "$" and i + 1 < n and src[i + 1] == "{":
                    i += 2
                    tpl_stack.append(1)
                    prev_kind, prev_val, prev_closed_cond = "punct", "{", False
                    break
                else:
                    i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            if not (allow_svelte_ignore and is_svelte_ignore(src[i + 2 : end])):
                line, col = line_col_of(src, i, base_line, base_col)
                findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            start = i
            end = src.find("*/", i + 2)
            i = n if end == -1 else end + 2
            inner = src[start + 2 : end] if end != -1 else src[start + 2 :]
            if not (allow_svelte_ignore and is_svelte_ignore(inner)):
                line, col = line_col_of(src, start, base_line, base_col)
                findings.append((line, col, preview(src[start:i])))
            continue
        if c == "/" and can_start_regex():
            j = i + 1
            in_class = False
            closed = False
            while j < n and src[j] not in ("\n", "\r"):
                if src[j] == "\\":
                    j += 2
                    continue
                if src[j] == "[":
                    in_class = True
                elif src[j] == "]":
                    in_class = False
                elif src[j] == "/" and not in_class:
                    j += 1
                    while j < n and src[j].isalpha():
                        j += 1
                    closed = True
                    break
                j += 1
            if closed:
                i = j
                prev_kind, prev_val, prev_closed_cond = "lit", "/", False
                continue
        if c == "{":
            if tpl_stack:
                tpl_stack[-1] += 1
            prev_kind, prev_val, prev_closed_cond = "punct", "{", False
            i += 1
            continue
        if c == "}":
            if tpl_stack:
                tpl_stack[-1] -= 1
                if tpl_stack[-1] == 0:
                    tpl_stack.pop()
                    i += 1
                    while i < n:
                        if src[i] == "\\":
                            i += 2
                        elif src[i] == "`":
                            i += 1
                            prev_kind, prev_val, prev_closed_cond = "lit", "`", False
                            break
                        elif src[i] == "$" and i + 1 < n and src[i + 1] == "{":
                            i += 2
                            tpl_stack.append(1)
                            prev_kind, prev_val, prev_closed_cond = "punct", "{", False
                            break
                        else:
                            i += 1
                    continue
            prev_kind, prev_val, prev_closed_cond = "punct", "}", False
            i += 1
            continue
        if c == "(":
            is_cond = prev_kind == "keyword" and prev_val in COND_KEYWORDS
            paren_stack.append(is_cond)
            prev_kind, prev_val, prev_closed_cond = "punct", "(", False
            i += 1
            continue
        if c == ")":
            was_cond = paren_stack.pop() if paren_stack else False
            prev_kind, prev_val, prev_closed_cond = "punct", ")", was_cond
            i += 1
            continue
        if c.isalpha() or c in ("_", "$", "#"):
            j = i + 1
            while j < n and (src[j].isalnum() or src[j] in ("_", "$")):
                j += 1
            word = src[i:j]
            if word in REGEX_PREV_KEYWORDS or word in COND_KEYWORDS:
                prev_kind, prev_val = "keyword", word
            else:
                prev_kind, prev_val = "ident", word
            prev_closed_cond = False
            i = j
            continue
        if c.isdigit():
            j = i + 1
            while j < n and (src[j].isalnum() or src[j] in ("_", ".")):
                j += 1
            prev_kind, prev_val, prev_closed_cond = "lit", "0", False
            i = j
            continue
        if src.startswith("=>", i):
            prev_kind, prev_val, prev_closed_cond = "punct", "=>", False
            i += 2
            continue
        if src.startswith("++", i) or src.startswith("--", i):
            prev_kind, prev_val, prev_closed_cond = "punct", src[i : i + 2], False
            i += 2
            continue
        if src.startswith("...", i):
            prev_kind, prev_val, prev_closed_cond = "punct", "...", False
            i += 3
            continue
        prev_kind, prev_val, prev_closed_cond = "punct", c, False
        i += 1
    return findings


def scan_css(
    src,
    base_line=1,
    base_col=1,
    allow_line_comments=False,
    allow_svelte_ignore=False,
):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        if c in ('"', "'"):
            q = c
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == q:
                    i += 1
                    break
                else:
                    i += 1
            continue
        if c in ("u", "U") and src[i : i + 4].lower() == "url(":
            j = i + 4
            while j < n and src[j].isspace():
                j += 1
            if j < n and src[j] not in ('"', "'"):
                while j < n and src[j] != ")":
                    if src[j] == "\\":
                        j += 2
                    else:
                        j += 1
                i = j + 1
                continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            start = i
            end = src.find("*/", i + 2)
            i = n if end == -1 else end + 2
            inner = src[start + 2 : end] if end != -1 else src[start + 2 :]
            if not (allow_svelte_ignore and is_svelte_ignore(inner)):
                line, col = line_col_of(src, start, base_line, base_col)
                findings.append((line, col, preview(src[start:i])))
            continue
        if allow_line_comments and c == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            line, col = line_col_of(src, i, base_line, base_col)
            findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        i += 1
    return findings


def find_matching_brace(src, start):
    i = start + 1
    n = len(src)
    depth = 1
    tpl_stack = []
    while i < n and depth > 0:
        c = src[i]
        if c in ('"', "'"):
            q = c
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == q:
                    i += 1
                    break
                else:
                    i += 1
            continue
        if c == "`":
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == "`":
                    i += 1
                    break
                elif src[i] == "$" and i + 1 < n and src[i + 1] == "{":
                    i += 2
                    tpl_stack.append(1)
                    break
                else:
                    i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i)
            i = n if nl == -1 else nl + 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            end = src.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if c == "{":
            if tpl_stack:
                tpl_stack[-1] += 1
            else:
                depth += 1
            i += 1
            continue
        if c == "}":
            if tpl_stack:
                tpl_stack[-1] -= 1
                if tpl_stack[-1] == 0:
                    tpl_stack.pop()
                    i += 1
                    while i < n:
                        if src[i] == "\\":
                            i += 2
                        elif src[i] == "`":
                            i += 1
                            break
                        elif src[i] == "$" and i + 1 < n and src[i + 1] == "{":
                            i += 2
                            tpl_stack.append(1)
                            break
                        else:
                            i += 1
                    continue
            else:
                depth -= 1
                if depth == 0:
                    return i
            i += 1
            continue
        i += 1
    return n


def scan_svelte_or_html(src, is_svelte=False):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        if src.startswith("<!--", i):
            start = i
            end = src.find("-->", i + 4)
            i = n if end == -1 else end + 3
            inner = src[start + 4 : end] if end != -1 else src[start + 4 :]
            if not (is_svelte and is_svelte_ignore(inner)):
                line, col = line_col_of(src, start)
                findings.append((line, col, preview(src[start:i])))
            continue
        if src[i] == "<":
            m_script = re.match(r"<script\b", src[i:], re.IGNORECASE)
            m_style = re.match(r"<style\b", src[i:], re.IGNORECASE)
            if m_script or m_style:
                tag_name = "script" if m_script else "style"
                j = i + len(tag_name) + 1
                while j < n and src[j] != ">":
                    if src[j] in ('"', "'"):
                        q = src[j]
                        j += 1
                        while j < n and src[j] != q:
                            j += 1
                    j += 1
                if j >= n:
                    break
                if src[j - 1] == "/":
                    i = j + 1
                    continue
                body_start = j + 1
                close_re = re.compile(rf"</{tag_name}\s*>", re.IGNORECASE)
                cm = close_re.search(src, body_start)
                body_end = cm.start() if cm else n
                body = src[body_start:body_end]
                bl, bc = line_col_of(src, body_start)
                if tag_name == "script":
                    findings.extend(
                        scan_js(
                            body,
                            bl,
                            bc,
                            allow_shebang=False,
                            allow_svelte_ignore=is_svelte,
                        )
                    )
                else:
                    findings.extend(
                        scan_css(
                            body,
                            bl,
                            bc,
                            allow_line_comments=False,
                            allow_svelte_ignore=is_svelte,
                        )
                    )
                i = cm.end() if cm else n
                continue
            if i + 1 < n and (src[i + 1].isalpha() or src[i + 1] in ("/", "!")):
                j = i + 1
                while j < n and src[j] != ">":
                    if src[j] in ('"', "'"):
                        q = src[j]
                        j += 1
                        while j < n and src[j] != q:
                            j += 1
                        j += 1
                        continue
                    if is_svelte and src[j] == "{":
                        end_b = find_matching_brace(src, j)
                        inner = src[j + 1 : end_b]
                        bl, bc = line_col_of(src, j + 1)
                        findings.extend(
                            scan_js(
                                inner,
                                bl,
                                bc,
                                allow_shebang=False,
                                allow_svelte_ignore=True,
                            )
                        )
                        j = end_b + 1
                        continue
                    j += 1
                i = j + 1
                continue
        if is_svelte and src[i] == "{":
            end_b = find_matching_brace(src, i)
            inner = src[i + 1 : end_b]
            offset = 0
            m_tag = re.match(r"^\s*[#/:@][a-zA-Z]+", inner)
            if m_tag:
                offset = m_tag.end()
            bl, bc = line_col_of(src, i + 1 + offset)
            findings.extend(
                scan_js(
                    inner[offset:],
                    bl,
                    bc,
                    allow_shebang=False,
                    allow_svelte_ignore=True,
                )
            )
            i = end_b + 1
            continue
        i += 1
    return findings


def scan_shell(src):
    findings = []
    lines = src.splitlines(keepends=True)
    idx = 0
    total = len(lines)
    if total > 0 and lines[0].startswith("#!"):
        idx = 1

    in_sq = False
    in_dq = False
    pending_heredocs = []

    while idx < total:
        line = lines[idx]
        line_no = idx + 1
        idx += 1

        if pending_heredocs:
            delim, strip_tabs = pending_heredocs[0]
            stripped = line.rstrip("\r\n")
            if strip_tabs:
                stripped = stripped.lstrip("\t")
            if stripped == delim:
                pending_heredocs.pop(0)
            continue

        i = 0
        n = len(line)
        brace_depth = 0
        while i < n:
            c = line[i]
            if in_sq:
                if c == "'":
                    in_sq = False
                i += 1
                continue
            if in_dq:
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                if c == '"':
                    in_dq = False
                i += 1
                continue
            if brace_depth > 0:
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                if c == "'":
                    in_sq = True
                elif c == '"':
                    in_dq = True
                elif c == "{":
                    brace_depth += 1
                elif c == "}":
                    brace_depth -= 1
                i += 1
                continue
            if c == "\\" and i + 1 < n:
                i += 2
                continue
            if c == "$" and i + 1 < n and line[i + 1] == "'":
                i += 2
                while i < n:
                    if line[i] == "\\" and i + 1 < n:
                        i += 2
                    elif line[i] == "'":
                        i += 1
                        break
                    else:
                        i += 1
                continue
            if c == "$" and i + 1 < n and line[i + 1] == "{":
                brace_depth = 1
                i += 2
                continue
            if c == "$" and i + 1 < n and line[i + 1] == "#":
                i += 2
                continue
            if c == "'":
                in_sq = True
                i += 1
                continue
            if c == '"':
                in_dq = True
                i += 1
                continue
            if c == "<" and i + 1 < n and line[i + 1] == "<" and not (i + 2 < n and line[i + 2] == "<"):
                j = i + 2
                strip_tabs = False
                if j < n and line[j] == "-":
                    strip_tabs = True
                    j += 1
                while j < n and line[j] in (" ", "\t"):
                    j += 1
                delim_chars = []
                while j < n and line[j] not in (" ", "\t", "\r", "\n", ";", "&", "|", ")", "<", ">"):
                    if line[j] in ('"', "'"):
                        q = line[j]
                        j += 1
                        while j < n and line[j] != q:
                            delim_chars.append(line[j])
                            j += 1
                        if j < n:
                            j += 1
                    elif line[j] == "\\" and j + 1 < n:
                        delim_chars.append(line[j + 1])
                        j += 2
                    else:
                        delim_chars.append(line[j])
                        j += 1
                delim = "".join(delim_chars)
                if delim:
                    pending_heredocs.append((delim, strip_tabs))
                i = j
                continue
            if c == "#":
                prev = line[i - 1] if i > 0 else ""
                if i == 0 or prev in (" ", "\t", ";", "&", "|", "(", ")"):
                    findings.append((line_no, i + 1, preview(line[i:])))
                    break
            i += 1
    return findings


def scan_sql(src):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        if c == "'":
            is_escape = i > 0 and src[i - 1] in ("e", "E") and (i == 1 or not (src[i - 2].isalnum() or src[i - 2] == "_"))
            i += 1
            while i < n:
                if is_escape and src[i] == "\\":
                    i += 2
                elif src[i] == "'":
                    if i + 1 < n and src[i + 1] == "'":
                        i += 2
                    else:
                        i += 1
                        break
                else:
                    i += 1
            continue
        if c == '"':
            i += 1
            while i < n:
                if src[i] == '"':
                    if i + 1 < n and src[i + 1] == '"':
                        i += 2
                    else:
                        i += 1
                        break
                else:
                    i += 1
            continue
        if c == "$":
            m = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", src[i:])
            if m:
                tag = m.group(0)
                end = src.find(tag, i + len(tag))
                if end == -1:
                    break
                i = end + len(tag)
                continue
        if c == "-" and i + 1 < n and src[i + 1] == "-":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            line, col = line_col_of(src, i)
            findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            start = i
            depth = 1
            i += 2
            while i < n and depth > 0:
                if src[i] == "/" and i + 1 < n and src[i + 1] == "*":
                    depth += 1
                    i += 2
                elif src[i] == "*" and i + 1 < n and src[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            line, col = line_col_of(src, start)
            findings.append((line, col, preview(src[start:i])))
            continue
        i += 1
    return findings


def scan_python(src):
    findings = []
    reader = io.StringIO(src).readline
    try:
        for tok in tokenize.generate_tokens(reader):
            if tok.type == tokenize.COMMENT:
                if tok.start == (1, 0) and tok.string.startswith("#!"):
                    continue
                findings.append((tok.start[0], tok.start[1] + 1, preview(tok.string)))
    except tokenize.TokenError:
        pass
    return findings


def scan_c_like_strings(src):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        if c == '"':
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            line, col = line_col_of(src, i)
            findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            start = i
            end = src.find("*/", i + 2)
            i = n if end == -1 else end + 2
            line, col = line_col_of(src, start)
            findings.append((line, col, preview(src[start:i])))
            continue
        i += 1
    return findings


def scan_toml(src):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        if src.startswith('"""', i):
            i += 3
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src.startswith('"""', i):
                    i += 3
                    break
                else:
                    i += 1
            continue
        if src.startswith("'''", i):
            end = src.find("'''", i + 3)
            i = n if end == -1 else end + 3
            continue
        if c == '"':
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if c == "'":
            end = src.find("'", i + 1)
            i = n if end == -1 else end + 1
            continue
        if c == "#":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            line, col = line_col_of(src, i)
            findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        i += 1
    return findings


def scan_yaml(src):
    findings = []
    lines = src.splitlines()
    block_indent = None
    for idx, line in enumerate(lines, 1):
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)
        if block_indent is not None:
            if not stripped:
                continue
            if indent > block_indent:
                continue
            block_indent = None
        i = 0
        n = len(line)
        in_sq = False
        in_dq = False
        while i < n:
            c = line[i]
            if in_sq:
                if c == "'":
                    if i + 1 < n and line[i + 1] == "'":
                        i += 2
                        continue
                    in_sq = False
                i += 1
                continue
            if in_dq:
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                if c == '"':
                    in_dq = False
                i += 1
                continue
            if c == "'":
                in_sq = True
                i += 1
                continue
            if c == '"':
                in_dq = True
                i += 1
                continue
            if c == "#" and (i == 0 or line[i - 1] in (" ", "\t")):
                findings.append((idx, i + 1, preview(line[i:])))
                break
            i += 1
        code_part = line[:i].rstrip()
        if re.search(r"(?:^|[:\-]\s+)[|>][0-9+-]*$", code_part):
            block_indent = indent
    return findings


def scan_protocol(src):
    findings = []
    i = 0
    n = len(src)
    while i < n:
        c = src[i]
        if c == '"':
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                elif src[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            continue
        if c == "#":
            nl = src.find("\n", i)
            end = n if nl == -1 else nl
            line, col = line_col_of(src, i)
            findings.append((line, col, preview(src[i:end])))
            i = end + 1
            continue
        i += 1
    return findings


def scan_dockerfile(src):
    findings = []
    for idx, line in enumerate(src.splitlines(), 1):
        s = line.lstrip()
        if s.startswith("#"):
            findings.append((idx, len(line) - len(s) + 1, preview(s)))
    return findings


def scan_makefile(src):
    findings = []
    for idx, line in enumerate(src.splitlines(), 1):
        if line.startswith("\t"):
            continue
        s = line.lstrip()
        if s.startswith("#"):
            findings.append((idx, len(line) - len(s) + 1, preview(s)))
            continue
        in_sq = False
        in_dq = False
        i = 0
        n = len(line)
        while i < n:
            c = line[i]
            if in_sq:
                if c == "'":
                    in_sq = False
                i += 1
                continue
            if in_dq:
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                if c == '"':
                    in_dq = False
                i += 1
                continue
            if c == "\\" and i + 1 < n:
                i += 2
                continue
            if c == "'":
                in_sq = True
                i += 1
                continue
            if c == '"':
                in_dq = True
                i += 1
                continue
            if c == "#":
                if (
                    i + 1 < n
                    and line[i + 1] == "#"
                    and re.match(r"^[a-zA-Z0-9_-]+:[^=]*$", line[:i])
                ):
                    break
                findings.append((idx, i + 1, preview(line[i:])))
                break
            i += 1
    return findings


def classify_file(rel, path):
    base = os.path.basename(rel)
    _, ext = os.path.splitext(rel)
    ext = ext.lower()
    if ext == ".rs":
        return "rust"
    if ext in JS_EXTS:
        return "js"
    if ext == ".svelte":
        return "svelte"
    if ext in (".html", ".htm"):
        return "html"
    if ext == ".css":
        return "css"
    if ext in (".scss", ".less"):
        return "scss"
    if ext in (".sh", ".bash"):
        return "shell"
    if ext == ".sql":
        return "sql"
    if ext == ".py":
        return "python"
    if ext == ".wit":
        return "wit"
    if ext == ".toml":
        return "toml"
    if ext in (".yml", ".yaml"):
        return "yaml"
    if ext == ".jsonc" or (ext == ".json" and base.startswith("tsconfig")):
        return "jsonc"
    if ext == ".protocol":
        return "protocol"
    if base == "Dockerfile" or base.endswith(".Dockerfile"):
        return "dockerfile"
    if base == "Makefile" or ext == ".mk":
        return "makefile"
    if not ext:
        try:
            with open(path, "rb") as fh:
                head = fh.readline(128)
            if head.startswith(b"#!"):
                line = head.decode("utf-8", errors="ignore")
                if any(sh in line for sh in ("bash", "/sh", "dash", "zsh")):
                    return "shell"
                if "python" in line:
                    return "python"
                if "node" in line or "bun" in line:
                    return "js"
        except OSError:
            return None
    return None


def scan_file(rel, path):
    kind = classify_file(rel, path)
    if kind is None:
        return None
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        src = fh.read()
    if kind == "rust":
        return scan_rust(src)
    if kind == "js":
        return scan_js(
            src,
            allow_shebang=True,
            allow_svelte_ignore=rel.lower().endswith(SVELTE_MODULE_EXTS),
        )
    if kind == "svelte":
        return scan_svelte_or_html(src, is_svelte=True)
    if kind == "html":
        return scan_svelte_or_html(src, is_svelte=False)
    if kind == "css":
        return scan_css(src, allow_line_comments=False)
    if kind == "scss":
        return scan_css(src, allow_line_comments=True)
    if kind == "shell":
        return scan_shell(src)
    if kind == "sql":
        return scan_sql(src)
    if kind == "python":
        return scan_python(src)
    if kind == "wit":
        return scan_c_like_strings(src)
    if kind == "toml":
        return scan_toml(src)
    if kind == "yaml":
        return scan_yaml(src)
    if kind == "jsonc":
        return scan_c_like_strings(src)
    if kind == "protocol":
        return scan_protocol(src)
    if kind == "dockerfile":
        return scan_dockerfile(src)
    if kind == "makefile":
        return scan_makefile(src)
    return []


def collect_repo_files(root):
    out = subprocess.check_output(
        ["git", "-C", root, "ls-files", "--cached", "--others", "--exclude-standard"],
        text=True,
    )
    files = []
    for rel in sorted(set(out.splitlines())):
        if not rel or any(rel.startswith(p) for p in SKIP_PREFIXES):
            continue
        full = os.path.join(root, rel)
        if os.path.isfile(full) and not os.path.islink(full):
            files.append((rel, full))
    return files


def _scan_target(target):
    rel, full = target
    return rel, scan_file(rel, full)


def main(argv):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    args = []
    list_files = False
    i = 0
    while i < len(argv):
        if argv[i] == "--root" and i + 1 < len(argv):
            root = os.path.abspath(argv[i + 1])
            i += 2
        elif argv[i] == "--list-files":
            list_files = True
            i += 1
        elif argv[i] in ("-h", "--help"):
            print("Usage: scripts/check-no-comments.py [--root DIR] [--list-files] [FILES...]")
            return 0
        else:
            args.append(argv[i])
            i += 1

    if args:
        targets = []
        for a in args:
            full = a if os.path.isabs(a) else os.path.join(root, a)
            if os.path.isfile(full):
                rel = os.path.relpath(full, root)
                targets.append((rel, full))
    else:
        targets = collect_repo_files(root)

    if list_files:
        for rel, full in targets:
            if classify_file(rel, full) is not None:
                print(rel)
        return 0

    workers = min(os.cpu_count() or 1, len(targets), 16)
    scanned = None
    if workers > 1 and len(targets) >= 32:
        chunksize = max(1, len(targets) // (workers * 4))
        try:
            with ProcessPoolExecutor(max_workers=workers) as executor:
                scanned = list(executor.map(_scan_target, targets, chunksize=chunksize))
        except (OSError, PermissionError):
            scanned = None
    if scanned is None:
        scanned = [_scan_target(target) for target in targets]

    checked = 0
    violations = 0
    for rel, res in scanned:
        if res is None:
            continue
        checked += 1
        for line, col, snippet in res:
            print(f"{rel}:{line}:{col}: forbidden comment: {snippet}", file=sys.stderr)
            violations += 1

    if violations:
        print(
            f"no-comments: failed ({violations} comment(s) found across {checked} code files)",
            file=sys.stderr,
        )
        return 1
    print(f"no-comments: ok ({checked} code files)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
