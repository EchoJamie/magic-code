#!/bin/sh
# Zero-dependency POSIX validator for Magic Code skills.
# Usage: sh validate-skill.sh <skill-dir>

set -u
unset LC_ALL

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  fail "usage: sh $0 <skill-dir>"
fi

skill_dir=$1

if [ ! -e "$skill_dir" ]; then
  fail "skill directory does not exist: $skill_dir"
fi
if [ ! -d "$skill_dir" ]; then
  fail "path is not a directory: $skill_dir"
fi

skill_real=$(cd -P -- "$skill_dir" 2>/dev/null && pwd -P) || fail "cannot resolve real path for: $skill_dir"
if [ "$skill_real" = "/" ]; then
  fail "skill directory cannot be filesystem root"
fi

dir_base=$(cd -- "$skill_dir" 2>/dev/null && basename -- "$(pwd -L)") || dir_base=$(basename -- "$skill_real")

skill_md="$skill_real/SKILL.md"
if [ ! -e "$skill_md" ] || [ ! -f "$skill_md" ]; then
  fail "SKILL.md not found in $skill_dir"
fi

# Resolve SKILL.md if it is a symlink and enforce containment.
if [ -L "$skill_md" ]; then
  skill_md_real=$(realpath "$skill_md" 2>/dev/null) || fail "broken symlink for SKILL.md: $skill_md"
  case "$skill_md_real" in
    "$skill_real/"*) ;;
    *) fail "SKILL.md symlink escapes skill directory: $skill_md -> $skill_md_real" ;;
  esac
else
  skill_md_real=$skill_md
fi

# 1. Byte size limit for SKILL.md (<= 262144 bytes).
skill_md_bytes=$(wc -c < "$skill_md_real" | tr -d ' \t\n\r')
if [ -z "$skill_md_bytes" ] || [ "$skill_md_bytes" -gt 262144 ]; then
  fail "SKILL.md exceeds 262144 bytes ($skill_md_bytes bytes)"
fi

# 2. Check symlinks inside skill directory for broken links or directory escape.
#    Trailing "/" on "$skill_real/" prevents prefix bypass such as /tmp/skill-evil.
find "$skill_real" -type l | while IFS= read -r link_path; do
  target_real=$(realpath "$link_path" 2>/dev/null) || fail "broken symlink inside skill directory: $link_path"
  case "$target_real" in
    "$skill_real"|"$skill_real/"*) ;;
    *) fail "symlink escapes skill directory: $link_path -> $target_real" ;;
  esac
done || exit 1

# 3. Parse YAML frontmatter within the first 8192 bytes using an awk state machine.
parse_frontmatter() {
  want_field=$1
  head -c 8192 "$skill_md_real" | LC_ALL=C awk -v want="$want_field" '
function ltrim(s) {
  sub(/^[ \t]+/, "", s)
  return s
}
function rtrim(s) {
  sub(/[ \t]+$/, "", s)
  return s
}
function trim(s) {
  return rtrim(ltrim(s))
}
function strip_trailing_comment(s,    i, n, ch, prev) {
  n = length(s)
  for (i = 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (ch == "#") {
      if (i == 1) return ""
      prev = substr(s, i - 1, 1)
      if (prev == " " || prev == "\t") {
        return rtrim(substr(s, 1, i - 1))
      }
    }
  }
  return rtrim(s)
}
function yaml_err(msg) {
  printf "Error: invalid YAML frontmatter: %s\n", msg > "/dev/stderr"
  parse_failed = 1
  exit 1
}
function flush_block(    i, last_ne, trail, ntrail, out, prev_more, blank_run, cur_more, j) {
  if (mode != "block") return
  last_ne = 0
  for (i = 1; i <= block_n; i++) {
    if (block_raw[i] != "") last_ne = i
  }
  if (last_ne == 0) {
    out = ""
    if (block_chomp == "+") {
      for (i = 1; i <= block_n; i++) out = out "\n"
    }
  } else {
    if (block_chomp == "-") {
      trail = ""
    } else if (block_chomp == "+") {
      ntrail = 1 + (block_n - last_ne)
      trail = ""
      for (i = 1; i <= ntrail; i++) trail = trail "\n"
    } else {
      trail = "\n"
    }
    if (block_style == "|") {
      out = block_raw[1]
      for (i = 2; i <= last_ne; i++) {
        out = out "\n" block_raw[i]
      }
      out = out trail
    } else {
      out = block_raw[1]
      prev_more = (block_raw[1] ~ /^[ \t]/)
      blank_run = (block_raw[1] == "" ? 1 : 0)
      for (i = 2; i <= last_ne; i++) {
        if (block_raw[i] == "") {
          blank_run++
        } else {
          cur_more = (block_raw[i] ~ /^[ \t]/)
          if (blank_run > 0) {
            if (block_raw[1] == "" && i == blank_run + 1) {
              for (j = 1; j <= blank_run; j++) out = out "\n"
            } else if (prev_more || cur_more) {
              for (j = 1; j <= blank_run + 1; j++) out = out "\n"
            } else {
              for (j = 1; j <= blank_run; j++) out = out "\n"
            }
            out = out block_raw[i]
          } else if (prev_more || cur_more) {
            out = out "\n" block_raw[i]
          } else {
            out = out " " block_raw[i]
          }
          blank_run = 0
          prev_more = cur_more
        }
      }
      out = out trail
    }
  }
  values[cur_key] = out
  present[cur_key] = 1
  block_n = 0
  delete block_raw
  mode = "top"
}
function scan_dquote(s,    i, n, ch, nxt, after) {
  n = length(s)
  dquote_cont = 0
  for (i = 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (ch == "\\") {
      if (i == n) {
        dquote_cont = 1
        return 0
      }
      nxt = substr(s, i + 1, 1)
      i++
      if (nxt == "n") quote_buf = quote_buf "\n"
      else if (nxt == "t") quote_buf = quote_buf "\t"
      else if (nxt == "r") quote_buf = quote_buf "\r"
      else if (nxt == "\"") quote_buf = quote_buf "\""
      else if (nxt == "\\") quote_buf = quote_buf "\\"
      else if (nxt == "/") quote_buf = quote_buf "/"
      else if (nxt == " ") quote_buf = quote_buf " "
      else if (nxt == "b") quote_buf = quote_buf "\b"
      else if (nxt == "0") quote_buf = quote_buf ""
      else quote_buf = quote_buf nxt
    } else if (ch == "\"") {
      after = substr(s, i + 1)
      if (after !~ /^[ \t]*(#.*)?$/) {
        yaml_err("unexpected trailing characters after double-quoted scalar")
      }
      return 1
    } else {
      quote_buf = quote_buf ch
    }
  }
  return 0
}
function scan_squote(s,    i, n, ch, after) {
  n = length(s)
  for (i = 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (ch == "\047") {
      if (i < n && substr(s, i + 1, 1) == "\047") {
        quote_buf = quote_buf "\047"
        i++
      } else {
        after = substr(s, i + 1)
        if (after !~ /^[ \t]*(#.*)?$/) {
          yaml_err("unexpected trailing characters after single-quoted scalar")
        }
        return 1
      }
    } else {
      quote_buf = quote_buf ch
    }
  }
  return 0
}
function handle_top(line,    colon_pos, key, rest, hdr, digits, c1) {
  if (line ~ /^[ \t]*(#.*)?$/) return
  if (line ~ /^[ \t]+/) {
    if (plain_cont_key != "") {
      rest = strip_trailing_comment(trim(line))
      if (rest != "") {
        values[plain_cont_key] = values[plain_cont_key] " " rest
      }
    }
    return
  }
  plain_cont_key = ""
  colon_pos = index(line, ":")
  if (colon_pos == 0) {
    yaml_err("expected key: value at line " NR)
  }
  key = substr(line, 1, colon_pos - 1)
  if (key !~ /^[A-Za-z0-9_-]+$/) {
    yaml_err("invalid YAML key \"" key "\" at line " NR)
  }
  rest = ltrim(substr(line, colon_pos + 1))

  if (rest == "" || substr(rest, 1, 1) == "#") {
    present[key] = 1
    values[key] = ""
    if (key == "disable-model-invocation") dmi_raw = ""
    return
  }

  c1 = substr(rest, 1, 1)
  if (c1 == "\"") {
    quote_buf = ""
    if (key == "disable-model-invocation") dmi_raw = rest
    if (scan_dquote(substr(rest, 2))) {
      present[key] = 1
      values[key] = quote_buf
    } else {
      mode = "dquote"
      cur_key = key
      dquote_blank = 0
    }
    return
  }
  if (c1 == "\047") {
    quote_buf = ""
    if (key == "disable-model-invocation") dmi_raw = rest
    if (scan_squote(substr(rest, 2))) {
      present[key] = 1
      values[key] = quote_buf
    } else {
      mode = "squote"
      cur_key = key
      squote_blank = 0
    }
    return
  }
  if (c1 == "|" || c1 == ">") {
    hdr = strip_trailing_comment(rest)
    if (hdr !~ /^[|>]([+-][1-9]?|[1-9][+-]?)?$/) {
      yaml_err("invalid block scalar header for " key " at line " NR)
    }
    if (key == "disable-model-invocation") dmi_raw = "<block>"
    cur_key = key
    block_style = c1
    digits = substr(hdr, 2)
    block_chomp = ""
    if (index(digits, "-") > 0) block_chomp = "-"
    else if (index(digits, "+") > 0) block_chomp = "+"
    gsub(/[+-]/, "", digits)
    block_exp_indent = (digits != "" ? digits + 0 : -1)
    block_indent = -1
    block_n = 0
    delete block_raw
    mode = "block"
    return
  }

  # Plain single-line (or multi-line plain continuation) scalar.
  rest = strip_trailing_comment(rest)
  present[key] = 1
  values[key] = rest
  if (key == "disable-model-invocation") {
    dmi_raw = rest
  } else if (key == "description") {
    plain_cont_key = key
  }
}
BEGIN {
  mode = "top"
  found_start = 0
  found_end = 0
  end_line = 0
  parse_failed = 0
  plain_cont_key = ""
  dmi_raw = ""
}
NR == 1 {
  sub(/^\357\273\277/, "", $0)
  sub(/\r$/, "", $0)
  if (trim($0) != "---") {
    yaml_err("SKILL.md line 1 must be ---")
  }
  found_start = 1
  next
}
{
  sub(/\r$/, "", $0)
  if ($0 ~ /^---[ \t]*$/) {
    if (mode == "dquote" || mode == "squote") {
      yaml_err("unterminated quoted scalar before closing ---")
    }
    flush_block()
    found_end = 1
    end_line = NR
    exit 0
  }

  if (mode == "block") {
    if ($0 ~ /^[ \t]*$/) {
      if (block_indent > 0 && length($0) > block_indent) {
        block_raw[++block_n] = substr($0, block_indent + 1)
      } else {
        block_raw[++block_n] = ""
      }
      next
    }
    if ($0 ~ /^[^ \t]/) {
      flush_block()
      handle_top($0)
      next
    }
    # Indented line in block scalar
    if (substr($0, 1, 1) == "\t") {
      yaml_err("tab indentation is not allowed in YAML block scalar at line " NR)
    }
    if (block_indent == -1) {
      if (block_exp_indent > 0) {
        block_indent = block_exp_indent
      } else {
        match($0, /^ +/)
        block_indent = RLENGTH
      }
    }
    match($0, /^ */)
    if (RLENGTH < block_indent) {
      yaml_err("invalid block scalar indentation at line " NR)
    }
    block_raw[++block_n] = substr($0, block_indent + 1)
    next
  }

  if (mode == "dquote") {
    if (dquote_cont) {
      if (scan_dquote(ltrim($0))) {
        present[cur_key] = 1
        values[cur_key] = quote_buf
        mode = "top"
      }
      next
    }
    if ($0 ~ /^[ \t]*$/) {
      if (dquote_blank == 0) {
        sub(/[ \t]+$/, "", quote_buf)
      }
      dquote_blank++
      quote_buf = quote_buf "\n"
      next
    }
    if (dquote_blank == 0) {
      sub(/[ \t]+$/, "", quote_buf)
      quote_buf = quote_buf " "
    }
    dquote_blank = 0
    if (scan_dquote(ltrim($0))) {
      present[cur_key] = 1
      values[cur_key] = quote_buf
      mode = "top"
    }
    next
  }

  if (mode == "squote") {
    if ($0 ~ /^[ \t]*$/) {
      if (squote_blank == 0) {
        sub(/[ \t]+$/, "", quote_buf)
      }
      squote_blank++
      quote_buf = quote_buf "\n"
      next
    }
    if (squote_blank == 0) {
      sub(/[ \t]+$/, "", quote_buf)
      quote_buf = quote_buf " "
    }
    squote_blank = 0
    if (scan_squote(ltrim($0))) {
      present[cur_key] = 1
      values[cur_key] = quote_buf
      mode = "top"
    }
    next
  }

  handle_top($0)
}
END {
  if (parse_failed) exit 1
  if (!found_start) {
    printf "Error: SKILL.md is empty\n" > "/dev/stderr"
    exit 1
  }
  if (!found_end) {
    printf "Error: YAML frontmatter missing closing --- within 8192 bytes\n" > "/dev/stderr"
    exit 1
  }
  if (want == "description") {
    if (present["description"]) printf "%s", values["description"]
    exit 0
  }
  if (present["name"] && index(values["name"], "\n") > 0) {
    printf "Error: frontmatter name must be a single line\n" > "/dev/stderr"
    exit 1
  }
  if (present["disable-model-invocation"] && index(dmi_raw, "\n") > 0) {
    dmi_raw = "<multiline>"
  }
  desc_trimmed = (present["description"] ? values["description"] : "")
  gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", desc_trimmed)
  printf "END_LINE=%d\n", end_line
  printf "NAME_PRESENT=%d\n", (present["name"] ? 1 : 0)
  printf "NAME=%s\n", (present["name"] ? values["name"] : "")
  printf "DESC_PRESENT=%d\n", (present["description"] ? 1 : 0)
  printf "DESC_EMPTY=%d\n", (desc_trimmed == "" ? 1 : 0)
  printf "DMI_PRESENT=%d\n", (present["disable-model-invocation"] ? 1 : 0)
  printf "DMI_RAW=%s\n", dmi_raw
}
'
}

meta_out=$(parse_frontmatter meta) || exit 1

end_line=""
name_present=0
skill_name=""
desc_present=0
desc_empty=1
dmi_present=0
dmi_raw=""

while IFS= read -r kv; do
  case "$kv" in
    END_LINE=*) end_line=${kv#END_LINE=} ;;
    NAME_PRESENT=*) name_present=${kv#NAME_PRESENT=} ;;
    NAME=*) skill_name=${kv#NAME=} ;;
    DESC_PRESENT=*) desc_present=${kv#DESC_PRESENT=} ;;
    DESC_EMPTY=*) desc_empty=${kv#DESC_EMPTY=} ;;
    DMI_PRESENT=*) dmi_present=${kv#DMI_PRESENT=} ;;
    DMI_RAW=*) dmi_raw=${kv#DMI_RAW=} ;;
  esac
done <<EOF
$meta_out
EOF

# 4. Validate name.
if [ "$name_present" != "1" ] || [ -z "$skill_name" ]; then
  fail "frontmatter missing required non-empty 'name'"
fi

name_chars=$(printf '%s' "$skill_name" | LC_CTYPE=UTF-8 wc -m | tr -d ' \t\n\r')
if [ "$name_chars" -gt 64 ]; then
  fail "name exceeds 64 characters ($name_chars chars): $skill_name"
fi

if ! printf '%s\n' "$skill_name" | LC_ALL=C grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$'; then
  fail "name must match ^[a-z0-9]+(-[a-z0-9]+)*\$: $skill_name"
fi

case "$skill_name" in
  connect|clear|btw|goal|ps|schedule|memory|compact|resume|rename|exit|status|wt|config|model|effort|skills|mcp|web|cluster|target|help)
    fail "name conflicts with built-in slash command '/$skill_name'"
    ;;
esac

# 5. Validate description.
if [ "$desc_present" != "1" ] || [ "$desc_empty" = "1" ]; then
  fail "frontmatter missing required non-empty 'description'"
fi

desc_chars=$(parse_frontmatter description | LC_CTYPE=UTF-8 wc -m | tr -d ' \t\n\r')
if [ "$desc_chars" -gt 1024 ]; then
  fail "description exceeds 1024 characters ($desc_chars chars)"
fi

# 6. Validate optional disable-model-invocation (strict unquoted lowercase true or false).
if [ "$dmi_present" = "1" ]; then
  case "$dmi_raw" in
    true|false) ;;
    *) fail "disable-model-invocation must be unquoted lowercase 'true' or 'false' (got: $dmi_raw)" ;;
  esac
fi

# 7. Validate SKILL.md body character limit (<= 20000 chars after frontmatter and following blank lines).
skill_md_has_nl=$(tail -c 1 "$skill_md_real" | wc -l | tr -d ' \t\n\r')
body_chars=$(LC_ALL=C awk -v end_line="$end_line" -v has_nl="$skill_md_has_nl" '
BEGIN {
  started = 0
  first = 1
}
NR <= end_line { next }
{
  sub(/\r$/, "", $0)
  if (!started) {
    if ($0 ~ /^[ \t]*$/) next
    started = 1
  }
  if (first) {
    printf "%s", $0
    first = 0
  } else {
    printf "\n%s", $0
  }
}
END {
  if (!first && has_nl == 1) printf "\n"
}
' "$skill_md_real" | LC_CTYPE=UTF-8 wc -m | tr -d ' \t\n\r')

if [ "$body_chars" -gt 20000 ]; then
  fail "SKILL.md body exceeds 20000 characters ($body_chars chars)"
fi

# 8. Validate references/ file byte sizes (<= 262144) and char limits (<= 20000).
refs_dir="$skill_real/references"
if [ -e "$refs_dir" ]; then
  if [ ! -d "$refs_dir" ]; then
    fail "references must be a directory: $refs_dir"
  fi
  find -L "$refs_dir" -type f ! -name '.*' | while IFS= read -r ref_file; do
    ref_real=$(realpath "$ref_file" 2>/dev/null) || fail "cannot resolve reference file: $ref_file"
    case "$ref_real" in
      "$skill_real/"*) ;;
      *) fail "reference file escapes skill directory: $ref_file -> $ref_real" ;;
    esac
    ref_bytes=$(wc -c < "$ref_real" | tr -d ' \t\n\r')
    if [ "$ref_bytes" -gt 262144 ]; then
      fail "reference file exceeds 262144 bytes ($ref_bytes bytes): $ref_file"
    fi
    ref_chars=$(LC_CTYPE=UTF-8 wc -m < "$ref_real" | tr -d ' \t\n\r')
    if [ "$ref_chars" -gt 20000 ]; then
      fail "reference file exceeds 20000 characters ($ref_chars chars): $ref_file"
    fi
  done || exit 1
fi

# 9. Validate Markdown relative links and script references in SKILL.md and references/.
extract_refs() {
  md_file=$1
  skip_frontmatter=$2
  LC_ALL=C awk -v skip_fm="$skip_frontmatter" '
function strip_inline_code(s,    out, i, n, j, k, p, q, found) {
  out = ""
  n = length(s)
  i = 1
  while (i <= n) {
    if (substr(s, i, 1) != "`") {
      out = out substr(s, i, 1)
      i++
      continue
    }
    j = i
    while (j <= n && substr(s, j, 1) == "`") j++
    k = j - i
    found = 0
    p = j
    while (p <= n) {
      if (substr(s, p, 1) != "`") {
        p++
        continue
      }
      q = p
      while (q <= n && substr(s, q, 1) == "`") q++
      if (q - p == k) {
        found = q
        break
      }
      p = q
    }
    if (found > 0) {
      i = found
    } else {
      out = out substr(s, i, k)
      i = j
    }
  }
  return out
}
BEGIN {
  fm_done = (skip_fm ? 0 : 1)
  fence = ""
}
{
  sub(/\r$/, "", $0)
  if (!fm_done) {
    if (NR == 1) { sub(/^\357\273\277/, "", $0); next }
    if ($0 ~ /^---[ \t\r]*$/) { fm_done = 1 }
    next
  }
  if ($0 ~ /^[ \t]*```/) {
    if (fence == "") { fence = "```"; next }
    else if (fence == "```") { fence = ""; next }
  }
  if ($0 ~ /^[ \t]*~~~/) {
    if (fence == "") { fence = "~~~"; next }
    else if (fence == "~~~") { fence = ""; next }
  }
  if (fence != "") next

  # A) Markdown links/images outside inline code: [label](target)
  plain = strip_inline_code($0)
  rest = plain
  while (match(rest, /\[[^]]*\]\([^)]+\)/)) {
    seg = substr(rest, RSTART, RLENGTH)
    open_p = index(seg, "](")
    tgt = substr(seg, open_p + 2, length(seg) - open_p - 2)
    printf "LINK\t%s\n", tgt
    rest = substr(rest, RSTART + RLENGTH)
  }

  # B) skill({ ..., relative: "..." }) calls
  rest = $0
  while (match(rest, /relative:[ \t]*("[^"]+"|\047[^\047]+\047)/)) {
    seg = substr(rest, RSTART, RLENGTH)
    sub(/^relative:[ \t]*["\047]/, "", seg)
    sub(/["\047]$/, "", seg)
    printf "REL\t%s\n", seg
    rest = substr(rest, RSTART + RLENGTH)
  }

  # C) Explicit script paths or shell script invocations (excluding flags and <...> placeholders)
  rest = $0
  while (match(rest, /(^|[ \t("\047`])((\.\.?\/)*scripts\/[^ \t)"\047`>]+)/)) {
    seg = substr(rest, RSTART, RLENGTH)
    sub(/^[ \t("\047`]+/, "", seg)
    printf "SCRIPT\t%s\n", seg
    rest = substr(rest, RSTART + RLENGTH)
  }
  rest = $0
  while (match(rest, /(^|[ \t("\047`])(sh|bash|zsh|python|python3|bun|node)[ \t]+([^ \t)"\047`]+)/)) {
    seg = substr(rest, RSTART, RLENGTH)
    sub(/^[ \t("\047`]*(sh|bash|zsh|python|python3|bun|node)[ \t]+/, "", seg)
    if (seg !~ /^-/) {
      printf "CMD\t%s\n", seg
    }
    rest = substr(rest, RSTART + RLENGTH)
  }
}
' "$md_file"
}

check_ref_path() {
  kind=$1
  raw=$2
  md_dir=$3
  md_file=$4

  # Trim surrounding whitespace
  clean=$(printf '%s' "$raw" | LC_ALL=C sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')

  if [ "$kind" = "LINK" ]; then
    # Strip optional markdown link title ("title" or 'title') before unwrapping <...>
    clean=$(printf '%s' "$clean" | LC_ALL=C sed -e 's/[[:space:]][[:space:]]*"[^"]*"[[:space:]]*$//' -e "s/[[:space:]][[:space:]]*'[^']*'[[:space:]]*$//" -e 's/[[:space:]]*$//')
    case "$clean" in
      \<*\>) clean=${clean#\<}; clean=${clean%\>} ;;
    esac
    # Strip #fragment and ?query
    clean=${clean%%\#*}
    clean=${clean%%\?*}
    [ -z "$clean" ] && return 0
    lower_clean=$(printf '%s' "$clean" | LC_ALL=C tr 'A-Z' 'a-z')
    case "$lower_clean" in
      http://*|https://*|mailto:*|tel:*|data:*) return 0 ;;
    esac
  else
    case "$clean" in
      \<*\>) clean=${clean#\<}; clean=${clean%\>} ;;
    esac
    # Skip documentation placeholders and template tokens
    case "$clean" in
      *\<*|*\>*|*xxx*|*'*'*) return 0 ;;
    esac
    if [ "$kind" = "CMD" ]; then
      # Only validate file-like script targets (skip bare command names without slash/extension or flags)
      case "$clean" in
        /*|'~'|'~/'*|file://*|.*|*/*|*.sh|*.py|*.js|*.ts|*.mjs|*.cjs|*.rb|*.pl) ;;
        *) return 0 ;;
      esac
    fi
  fi

  lower_ref=$(printf '%s' "$clean" | LC_ALL=C tr 'A-Z' 'a-z')
  case "$lower_ref" in
    /*|'~'|'~/'*|file://*)
      fail "absolute or home path reference not allowed in $md_file: $raw"
      ;;
  esac

  case "$clean" in
    ..|../*|*/..|*/../*)
      fail "parent traversal '..' not allowed in $md_file: $raw"
      ;;
  esac

  base_dir=$md_dir
  if [ "$kind" = "REL" ]; then
    base_dir=$skill_real
  elif [ "$kind" = "SCRIPT" ] || [ "$kind" = "CMD" ]; then
    if [ -e "$skill_real/$clean" ] || [ -L "$skill_real/$clean" ]; then
      base_dir=$skill_real
    fi
  fi

  candidate="$base_dir/$clean"
  if [ -e "$candidate" ] || [ -L "$candidate" ]; then
    resolved=$(realpath "$candidate" 2>/dev/null) || fail "broken reference target in $md_file: $raw"
    case "$resolved" in
      "$skill_real"|"$skill_real/"*) ;;
      *) fail "reference target escapes skill directory in $md_file: $raw -> $resolved" ;;
    esac
  elif [ "$kind" = "LINK" ]; then
    fail "missing reference target in $md_file: $raw"
  fi
}

check_markdown_file() {
  md_file=$1
  skip_fm=$2
  md_real=$(realpath "$md_file" 2>/dev/null) || fail "cannot resolve markdown file: $md_file"
  md_dir=$(dirname -- "$md_real")
  extract_refs "$md_real" "$skip_fm" | while IFS='	' read -r ref_kind ref_raw; do
    [ -z "$ref_kind" ] && continue
    check_ref_path "$ref_kind" "$ref_raw" "$md_dir" "$md_file"
  done || exit 1
}

check_markdown_file "$skill_md_real" 1

if [ -d "$refs_dir" ]; then
  find -L "$refs_dir" -type f ! -name '.*' | while IFS= read -r ref_file; do
    check_markdown_file "$ref_file" 0
  done || exit 1
fi

# 10. Non-fatal warning if declared name differs from directory name.
if [ "$skill_name" != "$dir_base" ]; then
  warn "skill name '$skill_name' does not match directory name '$dir_base'"
fi

exit 0
