# 3D-Copilot · audio demo

Demo page for **3D-Copilot: Knowledge-Driven and Interpretable Automated Spatial Object Music Mixing**
(Shaofan Yang, Kai Li and Ruochen Wang, Dolby Laboratories; submitted to ICASSP 2027).

**Page: <https://shaofanyang.github.io/3D-Mixing-Copilot/>**

- **Listen** – six Suno v5.5 songs, each switchable between the original stereo and a binaural
  rendering of the proposed system's 7.1.4 mix (S4), in lockstep.
- **7.1.4** – the full-length 12-channel masters for download, with their per-channel activity.
- **Knowledge and schema** – the 17 mixing-knowledge clauses of the planning prompt, the plan
  schema, the ten motion primitives and the validator's repair codes.

## Repository

| Path | Contents |
| --- | --- |
| `index.html`, `assets/` | the page: static HTML, CSS and JavaScript, no build step |
| `audio/stereo/`, `audio/binaural/` | 320 kbit/s MP3s streamed by the page, matched in BS.1770-4 loudness per song |
| `data/knowledge_clauses.json` | the 17 clauses as they appear in the planning prompt |
| `data/plan_schema.json` | JSON Schema of the plan |
| `data/plans/<Song>.S4.json` | the validated plan (GPT-5.4) behind each S4 mix |
| `prompts_suno.json` | the Suno prompts of the six songs |
| `SHA256SUMS.txt` | checksums of the WAV masters |
| `tools/build_site.py` | rebuilds `audio/` and `assets/data.js` from the WAV masters |
| `tools/serve.py` | local preview with HTTP Range support |

## Audio masters (release `audio-v1`)

The WAVs are assets of the GitHub release
[`audio-v1`](https://github.com/ShaofanYang/3D-Copilot/releases/tag/audio-v1), not part of the
git tree: the 7.1.4 files exceed GitHub's 100 MB file limit.

| Local folder | File | Format |
| --- | --- | --- |
| `stereo/` | `<Song>.wav` | original Suno stereo, 48 kHz, 24-bit |
| `binaural/` | `<Song>.714.S4.binaural.wav` | binaural rendering of the 7.1.4 mix through the TH Köln Neumann KU 100 HRIRs (`HRIR_L2354`), 48 kHz, 24-bit |
| `7.1.4/` | `<Song>.714.S4.wav` | 12 channels, 48 kHz, 24-bit PCM |

`<Song>` is the generation's file stem, e.g. `20260831_2MovingIntoSomething1`; the six stems
are listed in `SONGS` in `tools/build_site.py`.

Channel order of the 7.1.4 files: `L R C LFE Ls Rs Lrs Rrs Ltf Rtf Ltr Rtr`. The header is plain
PCM without a channel mask, so map the channels by index. The LFE channel is silent in all six mixes.

```bash
gh release download audio-v1 -R ShaofanYang/3D-Copilot
sha256sum -c SHA256SUMS.txt
```

## Rebuilding and publishing

1. Put the WAV masters into `stereo/`, `binaural/` and `7.1.4/` (git-ignored).
2. `python tools/build_site.py` (needs numpy, scipy and soundfile ≥ 0.12) re-encodes the MP3s and
   rewrites `assets/data.js` and `SHA256SUMS.txt`. The release tag is `RELEASE_TAG` in the script.
3. `python tools/serve.py`, then open <http://localhost:8123>.
4. Upload the WAVs and the checksums as release assets:

   ```bash
   gh release create audio-v1 stereo/*.wav binaural/*.wav 7.1.4/*.wav SHA256SUMS.txt --title "Audio masters" --notes "Stereo, binaural and 7.1.4 WAV masters of the 3D-Copilot demo."
   ```

5. In the repository settings, under *Pages*, deploy from the `main` branch, folder `/ (root)`.
