#!/usr/bin/env python3
"""
integrate_and_align.py
Unzips Colab-generated `chXX_xvec_audio.zip` (or `chXX_audio.zip`) into `volume-3/audio/chXX/`,
updates `volume-3/audio/catalog.json`, and aligns every clip's `sentences` and `words` timings
to the exact DOM tokenizer of `volume-3/audiobook.js`.

Usage:
    python production-archive/integrate_and_align.py --downloads ./downloads 40 41
"""
import argparse
import html as html_lib
import json
import re
import shutil
import zipfile
from pathlib import Path

TOKEN_RE = re.compile(r"[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*")


def strip_tags(s: str) -> str:
    return html_lib.unescape(re.sub(r"<[^>]+>", "", s)).strip()


def norm_words(s: str):
    return [m.lower().replace("’", "'") for m in TOKEN_RE.findall(s)]


def extract_dom_sentences(v3_html: str, ch: int):
    pat = re.compile(
        rf'<span class="reading-sentence" data-sentence="(remaining-chapter-{ch:03d}-[^"]+)">(.*?)</span>',
        re.S,
    )
    out = []
    for m in pat.finditer(v3_html):
        sid = m.group(1)
        txt = strip_tags(m.group(2))
        words = TOKEN_RE.findall(txt)
        out.append({"sid": sid, "words": words, "norm": [w.lower().replace("’", "'") for w in words]})
    return out


def align_chapter(repo: Path, v3_html: str, ch: int):
    timing_path = repo / "volume-3" / "audio" / f"ch{ch:02d}" / "timing.json"
    script_path = repo / "director-scripts" / f"ch{ch:02d}_director.json"
    timing = json.loads(timing_path.read_text(encoding="utf-8"))
    script = json.loads(script_path.read_text(encoding="utf-8"))
    dom_sents = extract_dom_sentences(v3_html, ch)
    if not dom_sents:
        print(f"WARNING: No DOM sentences found for Ch {ch}")
        return

    dom_stream = []
    for ds in dom_sents:
        for wi, w in enumerate(ds["words"]):
            nw = norm_words(w)
            dom_stream.append((ds["sid"], wi, nw[0] if nw else "", w))

    cursor, total_dom = 0, len(dom_stream)
    utt_by_id = {u["id"]: u for u in script["utterances"]}

    for seg in timing["segments"]:
        u = utt_by_id.get(seg.get("id"))
        seg_norm = norm_words(u["spoken_text"] if u else "")
        matched, search_cur = [], cursor
        for tok in seg_norm:
            found = -1
            for k in range(search_cur, min(total_dom, search_cur + 14)):
                if dom_stream[k][2] == tok:
                    found = k
                    break
            if found != -1:
                matched.append(dom_stream[found])
                search_cur = found + 1
        if matched:
            cursor = search_cur
        else:
            end_k = min(total_dom, cursor + max(1, len(seg_norm)))
            matched = dom_stream[cursor:end_k] or [dom_stream[min(cursor, total_dom - 1)]]
            cursor = min(total_dom, end_k)

        sids = []
        for sid, _, _, _ in matched:
            if sid not in sids:
                sids.append(sid)

        dur = float(seg.get("duration", 1.0))
        weights = [max(1, len(w_raw)) for _, _, _, w_raw in matched]
        w_sum, t, words_arr = sum(weights), 0.0, []
        for (sid, wi, _, _), wt in zip(matched, weights):
            step = dur * (wt / w_sum)
            words_arr.append({"sentence": sid, "word": wi, "start": round(t, 3), "end": round(t + step, 3)})
            t += step

        seg["sentences"] = sids
        seg["words"] = words_arr

    timing["revision"] = "20261212-qwen3-v07-aligned"
    timing_path.write_text(json.dumps(timing, ensure_ascii=False, indent=2), encoding="utf-8")
    covered = len({s for seg in timing["segments"] for s in seg.get("sentences", [])})
    print(f"✅ Aligned Ch {ch}: {len(timing['segments'])} clips -> {covered}/{len(dom_sents)} DOM sentences")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=".", help="Path to when-you-trap-a-tiger-story-reader repo root")
    ap.add_argument("--downloads", required=True, help="Directory containing chXX_xvec_audio.zip files")
    ap.add_argument("chapters", nargs="+", type=int)
    args = ap.parse_args()

    repo = Path(args.repo).resolve()
    dl_dir = Path(args.downloads).resolve()
    audio_dir = repo / "volume-3" / "audio"
    cat_path = audio_dir / "catalog.json"
    cat = json.loads(cat_path.read_text(encoding="utf-8"))
    v3_html = (repo / "volume-3" / "index.html").read_text(encoding="utf-8")

    for ch in args.chapters:
        zp = dl_dir / f"ch{ch:02d}_xvec_audio.zip"
        if not zp.exists():
            zp = dl_dir / f"ch{ch:02d}_audio.zip"
        if not zp.exists():
            raise FileNotFoundError(f"Missing zip for chapter {ch} in {dl_dir}")
        ch_dir = audio_dir / f"ch{ch:02d}"
        if ch_dir.exists():
            shutil.rmtree(ch_dir)
        ch_dir.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(zp, "r") as zf:
            zf.extractall(ch_dir)
        timing = json.loads((ch_dir / "timing.json").read_text(encoding="utf-8"))
        entry = {
            "chapter": ch,
            "segments": len(timing["segments"]),
            "duration": timing["duration"],
            "word_timing_coverage": timing.get("timing_coverage", 1.0),
            "source_issues": [],
        }
        cat["chapters"] = [c for c in cat["chapters"] if c["chapter"] != ch]
        cat["chapters"].append(entry)
        cat["chapters"].sort(key=lambda x: x["chapter"])
        cat["missing_chapters"] = [m for m in cat.get("missing_chapters", []) if m != ch]
        align_chapter(repo, v3_html, ch)

    cat_path.write_text(json.dumps(cat, ensure_ascii=False, indent=2), encoding="utf-8")
    print("🎉 catalog.json updated. missing_chapters:", cat["missing_chapters"])


if __name__ == "__main__":
    main()
