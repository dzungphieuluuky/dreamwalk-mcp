// JavaScript indexes strings in UTF-16 code units. Return ranges into the
// original string so astral characters and even split surrogates round-trip.
use std::collections::BTreeSet;

fn space(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 160 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

fn skip(s: &[u16], mut i: usize) -> usize {
    while i < s.len() && space(s[i]) {
        i += 1;
    }
    i
}

fn at(s: &[u16], i: usize, token: &[u8]) -> bool {
    s.get(i..i + token.len())
        .is_some_and(|slice| slice.iter().zip(token).all(|(&a, &b)| a == u16::from(b)))
}

// Return every complete top-level JSON value; an unfinished value is only
// emitted for the streaming display, never as an executable object.
pub fn json(s: &[u16], out: &mut Vec<u32>, partial: bool) {
    let mut i = 0;
    while i < s.len() {
        let open = s[i];
        let close = match open {
            123 => 125,
            91 => 93,
            _ => {
                i += 1;
                continue;
            }
        };
        let start = i;
        let mut depth = 1;
        let mut quoted = false;
        i += 1;
        while i < s.len() && depth > 0 {
            let c = s[i];
            i += 1;
            if quoted && c == 92 {
                i = (i + 1).min(s.len());
            } else if c == 34 {
                quoted = !quoted;
            } else if !quoted && c == open {
                depth += 1;
            } else if !quoted && c == close {
                depth -= 1;
            }
        }
        if depth == 0 || partial {
            out.extend([start as u32, i as u32]);
        }
    }
}

fn attributes(s: &[u16], mut i: usize, end: usize) -> Option<[u32; 4]> {
    let mut fields = [0; 4];
    let mut seen = BTreeSet::new();
    while i < end {
        let start = skip(s, i);
        if start == end {
            break;
        }
        if start == i {
            return None;
        }
        i = start;
        while i < end && matches!(s[i], 45 | 48..=58 | 65..=90 | 95 | 97..=122) {
            i += 1;
        }
        let name = &s[start..i];
        if name.is_empty() || !seen.insert(name) {
            return None;
        }
        i = skip(s, i);
        if s[i] != 61 {
            return None;
        }
        i = skip(s, i + 1);
        let quote = s[i];
        if !matches!(quote, 34 | 39) {
            return None;
        }
        i += 1;
        let value = i;
        while i < end && s[i] != quote {
            i += 1;
        }
        if i == end {
            return None;
        }
        let span = [value as u32, i as u32];
        if name.len() == 2 && at(name, 0, b"id") {
            fields[..2].copy_from_slice(&span);
        }
        if name.len() == 4 && at(name, 0, b"tool") {
            fields[2..].copy_from_slice(&span);
        }
        i += 1;
    }
    Some(fields)
}

fn args_end(s: &[u16], mut i: usize, cdata: bool) -> Option<usize> {
    let mut quoted = false;
    while i < s.len() {
        match s[i] {
            93 if cdata && at(s, i, b"]]>") => return Some(i),
            92 if !cdata && quoted => i += 1,
            34 if !cdata => quoted = !quoted,
            60 if !cdata && !quoted && at(s, i, b"</args>") => return Some(i),
            _ => {}
        }
        i += 1;
    }
    None
}

// Each record is [id_start,id_end,tool_start,tool_end,args_start,args_end,status].
// Status 0 is streaming, 1 needs JSON validation, 2 is malformed.
pub fn xml(s: &[u16], out: &mut Vec<u32>, include_fenced: bool) {
    let mut i = 0;
    let mut fence = None;
    while i < s.len() {
        if (i == 0 || matches!(s[i - 1], 10 | 13 | 0x2028 | 0x2029))
            && matches!(s[i], 32 | 96 | 126)
        {
            let mut p = i;
            while p < s.len() && p < i + 3 && s[p] == 32 {
                p += 1;
            }
            if p < s.len() && matches!(s[p], 96 | 126) {
                let marker = s[p];
                let mut tail = p;
                while tail < s.len() && s[tail] == marker {
                    tail += 1;
                }
                if tail - p >= 3 {
                    i = tail;
                    while i < s.len() && !matches!(s[i], 10 | 13) {
                        i += 1;
                    }
                    match fence {
                        None => fence = Some((marker, tail - p)),
                        Some((m, n))
                            if m == marker
                                && tail - p >= n
                                && s[tail..i].iter().copied().all(space) =>
                        {
                            fence = None
                        }
                        _ => {}
                    }
                    continue;
                }
            }
        }
        if s[i] != 60
            || !at(s, i, b"<mcp_call")
            || !s.get(i + 9).is_some_and(|&c| space(c) || c == 62)
        {
            i += 1;
            continue;
        }
        let start = i + 9;
        i = start;
        while i < s.len() && !matches!(s[i], 60 | 62) {
            i += 1;
        }
        if i == s.len() || s[i] != 62 {
            continue;
        }
        let end = i;
        i += 1;
        if fence.is_some() && !include_fenced {
            continue;
        }
        let fields = attributes(s, start, end).unwrap_or_default();
        out.extend(fields);
        out.extend([0, 0, 0]);
        let status = out.len() - 1;
        if fields[0] == fields[1] || fields[2] == fields[3] {
            out[status] = 2;
            continue;
        }
        let opening = skip(s, i);
        if !at(s, opening, b"<args>") {
            let mut tail = s.len();
            while tail > opening && space(s[tail - 1]) {
                tail -= 1;
            }
            let len = tail - opening;
            if len > 6 || !at(s, opening, &b"<args>"[..len]) {
                out[status] = 2;
            }
            continue;
        }
        let mut body = skip(s, opening + 6);
        let cdata = at(s, body, b"<![CDATA[");
        if cdata {
            body += 9;
        }
        let Some(end) = args_end(s, body, cdata) else {
            break;
        };
        i = end + if cdata { 3 } else { 0 };
        let close = skip(s, i);
        if at(s, close, b"</args>") {
            let last = skip(s, close + 7);
            if at(s, last, b"</mcp_call>") {
                i = last + 11;
                out[status - 2..=status].copy_from_slice(&[body as u32, end as u32, 1]);
                continue;
            }
        }
        if (i..s.len()).any(|p| s[p] == 60 && at(s, p, b"</mcp_call>")) {
            out[status] = 2;
        }
    }
}

// The host validates JSON via JSON.parse, then provides 1 for a start, 2 for
// an end and 0 for other rows. Keep each open group independent so an orphan
// end cannot complete a different group.
pub fn groups(rows: &[u16], out: &mut Vec<u32>) {
    let mut start = None;
    for (i, kind) in rows.iter().enumerate() {
        match kind {
            1 => {
                if let Some(previous) = start.replace(i as u32) {
                    out.extend([previous, i as u32, 0]);
                }
            }
            2 => {
                if let Some(first) = start.take() {
                    out.extend([first, i as u32 + 1, 1]);
                }
            }
            _ => {}
        }
    }
    if let Some(first) = start {
        out.extend([first, rows.len() as u32, 0]);
    }
}

// Display extraction and invoke validation historically accept different tag boundaries.
pub fn parameter_end(s: &[u16], mut i: usize, in_invoke: bool) -> i32 {
    let mut depth = 1;
    let mut first_close = -1;
    while i < s.len() {
        if s[i] == b'<' as u16 {
            if at(s, i, b"</parameter>") {
                depth -= 1;
                if depth == 0 {
                    return i as i32;
                }
                if first_close < 0 {
                    first_close = i as i32;
                }
                i += 12;
                continue;
            }
            if at(s, i, b"<parameter") {
                let next = s.get(i + 10);
                if matches!(next, Some(32 | 62)) || (in_invoke && matches!(next, Some(9 | 10 | 13)))
                {
                    depth += 1;
                }
            } else if in_invoke && at(s, i, b"</invoke>") {
                let rest = skip(s, i + 9);
                if rest == s.len() || at(s, rest, b"<invoke") || at(s, rest, b"</function_calls>") {
                    break;
                }
            }
        }
        i += 1;
    }
    first_close
}

#[cfg(test)]
mod tests {
    use super::*;
    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn parameter_boundaries_preserve_both_scanners() {
        let inner = "🦀<parameter\tname='x'>value";
        let outer = format!("{inner}</parameter> tail");
        let text = units(&format!("{outer}</parameter>"));
        assert_eq!(parameter_end(&text, 0, false), units(inner).len() as i32);
        assert_eq!(parameter_end(&text, 0, true), units(&outer).len() as i32);
        let broken = units("x</invoke>\u{feff}<invoke name='next'></parameter>");
        assert_eq!(parameter_end(&broken, 0, true), -1);
        assert_eq!(parameter_end(&broken, 0, false), (broken.len() - 12) as i32);
    }

    #[test]
    fn escaped_quotes_and_incomplete_groups() {
        let first = r#"{"value":"\"}{🦀","nested":[{}]}"#;
        let input = units(&format!("{first}{{\"next\":"));
        let mut spans = vec![];
        json(&input, &mut spans, false);
        assert_eq!(spans, [0, units(first).len() as u32]);
        spans.clear();
        json(&input, &mut spans, true);
        assert_eq!(spans.len(), 4);
        assert_eq!(spans[3], input.len() as u32);
    }

    #[test]
    fn streaming_is_never_complete_early() {
        for body in [r#"{"x":"\"</args>🦀"}"#, r#"<![CDATA[{"x":"</args>"}]]>"#] {
            let input = units(&format!(
                r#"<mcp_call id='a' tool="t"><args>{body}</args></mcp_call>"#
            ));
            for end in 0..=input.len() {
                let mut out = vec![];
                xml(&input[..end], &mut out, false);
                assert_eq!(out.last() == Some(&1), end == input.len());
            }
        }
    }
    #[test]
    fn fences_and_bad_attributes() {
        let input =
            units("~~~xml\n<mcp_call id='a' tool='b'>\n~~~\n<mcp_call id='c' id='d' tool='x'>");
        let mut out = vec![];
        xml(&input, &mut out, false);
        assert_eq!(out, [0, 0, 0, 0, 0, 0, 2]);
        out.clear();
        xml(&input, &mut out, true);
        assert_eq!(out.len(), 14);
        assert_eq!(out[6], 2);
    }
    #[test]
    fn independent_groups() {
        let mut out = vec![];
        groups(&[2, 1, 0, 1, 2, 1, 0], &mut out);
        assert_eq!(out, [1, 3, 0, 3, 5, 1, 5, 7, 0]);
    }
}
