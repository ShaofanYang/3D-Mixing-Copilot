#!/usr/bin/env python3
"""Build the audio and data assets of the 3D-Copilot demo page.

Inputs (repository root; <Key> is a file stem such as 20260831_2MovingIntoSomething1)
    stereo/<Key>.wav                     original Suno stereo, 48 kHz / 24 bit
    binaural/<Key>.714.S4.binaural.wav   binaural render of the S4 7.1.4 mix
    7.1.4/<Key>.714.S4.wav               S4 7.1.4 mix, 12 channels
    prompts_suno.json                    Suno prompts (trailing commas tolerated)
    data/plans/<Key>.S4.json             the validated plan behind each S4 mix

Outputs
    audio/{stereo,binaural}/<Key>.mp3   320 kbit/s CBR, loudness-matched per song
    assets/data.js                      everything the page draws (window.DEMO_DATA)
    SHA256SUMS.txt                      checksums of the WAVs published as release assets

The WAV masters are not committed (the 7.1.4 files exceed GitHub's 100 MB file
limit); they are uploaded as assets of the GitHub release RELEASE_TAG, and the
page links to them there.

    python tools/build_site.py             # full build
    python tools/build_site.py --skip-mp3  # keep the MP3s, rebuild data.js only

Requires numpy, scipy and soundfile >= 0.12 (libsndfile >= 1.1 writes MP3).
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import lfilter

ROOT = Path(__file__).resolve().parent.parent
REPO = "ShaofanYang/3D-Copilot"
RELEASE_TAG = "audio-v1"
RELEASE_URL = f"https://github.com/{REPO}/releases/download/{RELEASE_TAG}/"

# (file stem, display title, "index" in prompts_suno.json), in listening-test order.
SONGS = [
    ("20260831_2MovingIntoSomething1", "Moving Into Something", 2),
    ("20260831_3CarryYouKindly1", "Carry You Kindly", 3),
    ("20260831_5KickWide2", "Kick Wide", 5),
    ("20260831_6LeavetheWindowOpen1", "Leave the Window Open", 6),
    ("20260831_7Brand-NewMorning1", "Brand-New Morning", 7),
    ("20260831_8PorchLightBurningLow1", "Porch Light Burning Low", 8),
]

# Channel order of the 7.1.4 WAVs (plain PCM header, no channel mask) and the
# BS.1770-4 channel weights: +1.5 dB for the side surrounds, LFE excluded.
CHANNELS_714 = ["L", "R", "C", "LFE", "Ls", "Rs", "Lrs", "Rrs", "Ltf", "Rtf", "Ltr", "Rtr"]
WEIGHTS_714 = [1.0, 1.0, 1.0, 0.0, 1.41, 1.41, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0]

TARGET_LUFS = -18.0     # both web versions of a song are matched to this ...
PEAK_CEIL_DB = -1.0     # ... or lower, if the matching gain would push a peak above this
ENV_HOP_S = 0.25        # 7.1.4 channel-activity frame length
ENV_FLOOR_DB = -100.0   # activity quantisation: dB = floor + 0.5 * q; q = 0 means silent
ENV_STEP_DB = 0.5
WAVE_COLUMNS = 1000     # columns of the waveform overview under each player


# --------------------------------------------------------------------------- #
#  Measurement                                                                #
# --------------------------------------------------------------------------- #
def k_weighting(sr: int):
    """BS.1770-4 pre-filter (high shelf, then RLB high-pass) for any sample rate."""
    f0, gain_db, q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = np.tan(np.pi * f0 / sr)
    vh = 10.0 ** (gain_db / 20.0)
    vb = vh ** 0.4996667741545416
    a0 = 1.0 + k / q + k * k
    shelf = ([(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0,
              (vh - vb * k / q + k * k) / a0],
             [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0])
    f0, q = 38.13547087602444, 0.5003270373238773
    k = np.tan(np.pi * f0 / sr)
    a0 = 1.0 + k / q + k * k
    highpass = ([1.0, -2.0, 1.0],
                [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0])
    return shelf, highpass


def integrated_loudness(x: np.ndarray, sr: int, weights) -> float:
    """BS.1770-4 integrated loudness (LUFS) of an (n, channels) array."""
    (b1, a1), (b2, a2) = k_weighting(sr)
    step = int(round(0.1 * sr))                 # gating blocks: 4 steps, 75 % overlap
    n_steps = x.shape[0] // step
    power = np.zeros(max(n_steps - 3, 0))
    for c, w in enumerate(weights):
        if w == 0.0 or power.size == 0:
            continue
        y = lfilter(b2, a2, lfilter(b1, a1, x[:, c].astype(np.float64)))
        ms = np.mean(y[: n_steps * step].reshape(n_steps, step) ** 2, axis=1)
        power += w * np.convolve(ms, np.full(4, 0.25), mode="valid")
    if power.size == 0:
        return float("-inf")
    block_lufs = -0.691 + 10.0 * np.log10(np.maximum(power, 1e-20))
    above_abs = block_lufs > -70.0
    if not above_abs.any():
        return float("-inf")
    relative = -0.691 + 10.0 * np.log10(power[above_abs].mean()) - 10.0
    gated = power[above_abs & (block_lufs > relative)]
    return float(-0.691 + 10.0 * np.log10(gated.mean()))


def db(v) -> np.ndarray:
    return 20.0 * np.log10(np.maximum(np.asarray(v, dtype=np.float64), 1e-10))


def channel_activity(x: np.ndarray, sr: int) -> np.ndarray:
    """(channels, frames) uint8: RMS per ENV_HOP_S frame, quantised in dBFS."""
    hop = int(round(ENV_HOP_S * sr))
    starts = np.arange(0, x.shape[0], hop)
    counts = np.diff(np.append(starts, x.shape[0]))
    q = np.empty((x.shape[1], starts.size), dtype=np.uint8)
    for c in range(x.shape[1]):
        ms = np.add.reduceat(x[:, c].astype(np.float64) ** 2, starts) / counts
        level = 10.0 * np.log10(np.maximum(ms, 1e-20))
        q[c] = np.clip(np.round((level - ENV_FLOOR_DB) / ENV_STEP_DB), 0, 255)
    return q


def waveform(x: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Peak and RMS per column over all channels, square-root compressed to uint8."""
    edges = np.linspace(0, x.shape[0], WAVE_COLUMNS + 1).astype(np.int64)[:-1]
    counts = np.diff(np.append(edges, x.shape[0]))
    peak = np.maximum.reduceat(np.abs(x).max(axis=1), edges)
    rms = np.sqrt(np.add.reduceat((x.astype(np.float64) ** 2).mean(axis=1), edges) / counts)

    def q(v):
        return np.clip(np.round(np.sqrt(np.clip(v, 0.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    return q(peak), q(rms)


def b64(a: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(a, dtype=np.uint8).tobytes()).decode("ascii")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------- #
#  Inputs and outputs                                                         #
# --------------------------------------------------------------------------- #
def load_prompts(path: Path) -> dict[int, dict]:
    text = path.read_text(encoding="utf-8")
    text = re.sub(r",(\s*[}\]])", r"\1", text)          # tolerate trailing commas
    return {int(p["index"]): p for p in json.loads(text)["prompts"]}


def mp3_path(key: str, version: str) -> Path:
    return ROOT / "audio" / version / f"{key}.mp3"


def write_mp3(path: Path, x: np.ndarray, sr: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        # compression_level 0.0 is libsndfile's highest MPEG setting: 320 kbit/s CBR
        sf.write(str(path), x.astype(np.float32), sr, format="MP3",
                 subtype="MPEG_LAYER_III", bitrate_mode="CONSTANT", compression_level=0.0)
    except (TypeError, ValueError, sf.LibsndfileError) as exc:
        raise SystemExit(f"MP3 writing failed ({exc}); it needs soundfile >= 0.12 "
                         f"with libsndfile >= 1.1 (found {sf.__libsndfile_version__}).")


def file_entry(path: Path) -> dict:
    return {"name": path.name, "bytes": path.stat().st_size, "sha256": sha256(path)}


def build_song(key: str, title: str, prompt: dict, skip_mp3: bool) -> dict:
    src = {"stereo": ROOT / "stereo" / f"{key}.wav",
           "binaural": ROOT / "binaural" / f"{key}.714.S4.binaural.wav",
           "mc": ROOT / "7.1.4" / f"{key}.714.S4.wav"}
    for p in src.values():
        if not p.is_file():
            raise SystemExit(f"missing input: {p.relative_to(ROOT)}")

    # Two-channel versions: match integrated loudness, never push a peak past the ceiling.
    two = {}
    for v in ("stereo", "binaural"):
        x, sr = sf.read(str(src[v]), dtype="float32", always_2d=True)
        two[v] = {"x": x, "sr": sr, "lufs": integrated_loudness(x, sr, [1.0] * x.shape[1]),
                  "peak": float(db(np.abs(x).max()))}
    target = TARGET_LUFS
    excess = max(t["peak"] + target - t["lufs"] for t in two.values()) - PEAK_CEIL_DB
    target -= max(excess, 0.0)

    web, wave, report = {}, {}, {}
    for v, t in two.items():
        gain = target - t["lufs"]
        y = t["x"] * np.float32(10.0 ** (gain / 20.0))
        peak, rms = waveform(y)
        wave[v] = {"peak": b64(peak), "rms": b64(rms)}
        out = mp3_path(key, v)
        if not skip_mp3:
            write_mp3(out, y, t["sr"])
        if out.is_file():
            kbps = out.stat().st_size * 8 / 1000 / (y.shape[0] / t["sr"])
            dec, _ = sf.read(str(out), dtype="float32", always_2d=True)
            report[v] = (t["lufs"], gain, kbps, float(db(np.abs(dec).max())))
        web[v] = {"src": out.relative_to(ROOT).as_posix(), "lufs": round(t["lufs"], 2),
                  "gain_db": round(gain, 2)}
    duration = two["stereo"]["x"].shape[0] / two["stereo"]["sr"]
    del two

    # 7.1.4: per-channel statistics and activity.
    x, sr = sf.read(str(src["mc"]), dtype="float32", always_2d=True)
    if x.shape[1] != len(CHANNELS_714):
        raise SystemExit(f"{src['mc'].name}: expected 12 channels, found {x.shape[1]}")
    rms = [float(db(np.sqrt(np.mean(x[:, c].astype(np.float64) ** 2)))) for c in range(x.shape[1])]
    peak = [float(db(np.abs(x[:, c]).max())) for c in range(x.shape[1])]
    mc = {"lufs": round(integrated_loudness(x, sr, WEIGHTS_714), 2),
          "rms_db": [round(r, 1) if r > -99 else None for r in rms],
          "peak_db": [round(p, 1) if p > -99 else None for p in peak],
          "frames": int(np.ceil(x.shape[0] / int(round(ENV_HOP_S * sr)))),
          "activity": b64(channel_activity(x, sr))}
    del x

    plan_path = ROOT / "data" / "plans" / f"{key}.S4.json"
    plan = json.loads(plan_path.read_text(encoding="utf-8")) if plan_path.is_file() else None
    if plan is None:
        print(f"  note: no plan at {plan_path.relative_to(ROOT)}")

    lufs_s, gain_s, kbps_s, pk_s = report.get("stereo", (0, 0, 0, 0))
    lufs_b, gain_b, kbps_b, pk_b = report.get("binaural", (0, 0, 0, 0))
    lfe = "silent" if mc["rms_db"][3] is None else f"{mc['rms_db'][3]} dBFS"
    print(f"{key:32s} stereo {lufs_s:6.2f} LUFS {gain_s:+5.2f} dB  binaural {lufs_b:6.2f} LUFS "
          f"{gain_b:+5.2f} dB | mp3 {kbps_s:5.1f}/{kbps_b:5.1f} kbit/s, decoded peak "
          f"{pk_s:5.2f}/{pk_b:5.2f} dBFS | 7.1.4 {mc['lufs']:6.2f} LUFS, LFE {lfe}")

    return {
        "key": key,
        "title": title,
        "style": prompt.get("style", ""),
        "prompt": prompt.get("prompt", ""),
        "duration": round(duration, 3),
        "web": web,
        "wave": wave,
        "mc": mc,
        "files": {v: file_entry(p) for v, p in src.items()},
        "plan": plan,
        "plan_src": plan_path.relative_to(ROOT).as_posix() if plan else None,
    }


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--skip-mp3", action="store_true",
                    help="keep the existing MP3s and rebuild assets/data.js only")
    args = ap.parse_args(argv)

    prompts = load_prompts(ROOT / "prompts_suno.json")
    songs = [build_song(key, title, prompts.get(idx, {}), args.skip_mp3)
             for key, title, idx in SONGS]

    # audio/ is a build output: drop MP3s of songs that are no longer listed.
    keep = {mp3_path(key, v) for key, _, _ in SONGS for v in ("stereo", "binaural")}
    for stale in sorted((ROOT / "audio").glob("*/*.mp3")):
        if stale not in keep:
            stale.unlink()
            print(f"removed stale {stale.relative_to(ROOT).as_posix()}")

    payload = {
        "generated_by": "tools/build_site.py",
        "repo": REPO,
        "release": {"tag": RELEASE_TAG, "download": RELEASE_URL,
                    "page": f"https://github.com/{REPO}/releases/tag/{RELEASE_TAG}"},
        "channels714": CHANNELS_714,
        "activity": {"hop_s": ENV_HOP_S, "floor_db": ENV_FLOOR_DB, "step_db": ENV_STEP_DB},
        "target_lufs": TARGET_LUFS,
        "songs": songs,
    }
    js = ("// Generated by tools/build_site.py -- do not edit by hand.\n"
          "window.DEMO_DATA = " + json.dumps(payload, separators=(",", ":")) + ";\n")
    (ROOT / "assets").mkdir(exist_ok=True)
    (ROOT / "assets" / "data.js").write_text(js, encoding="utf-8", newline="\n")

    lines = sorted(f"{f['sha256']}  {f['name']}" for s in songs for f in s["files"].values())
    (ROOT / "SHA256SUMS.txt").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print(f"wrote assets/data.js ({len(js) / 1024:.0f} KiB) and SHA256SUMS.txt ({len(lines)} files)")


if __name__ == "__main__":
    main()
