# raea cloud's ears (12-03): what's said in a piece of sound, word by word, timed to its sound. NVIDIA's Parakeet TDT
# 0.6B v3 (CC-BY-4.0; NeMo, Apache-2.0) on a GPU: the model raea hears with on a Mac (parakeet-mlx), so a cut's words
# are timed the same in the cloud as at home. Whisper large-v3 on OpenRouter, which this replaces, guessed its word
# times and heard a clipped word whole, and StreetTalk's cuts put their out points on those times ("really goo-").
# Parakeet hears the words; Qwen3-ForcedAligner-0.6B (Apache-2.0) then times each one on the sound, where it knows the
# language; each word is then widened onto the gaps around its sound (words_edges.py), so a cut on its edge is in a
# pause. Measured 12-03 on StreetTalk's takes against the sound's own edges: word ends early (a cut there clips the
# word) 12% of the time, against Whisper's 57% and Parakeet's own 28%; starts within 35 ms (median); and a word clipped
# in the take is timed to where its sound stops (3 of 25 placed past it, Whisper 22). About 1.3 s for 20 s of sound.
# The farm's POST /v1/words calls it (farm.py), falling back to Whisper (Groq) when it can't be reached.
#
#   MODAL_PROFILE=raea modal deploy deploy/modal/words.py
#   Hear().words.remote(mp3_bytes) -> {model, duration, text, words: [{text, start, end}]}   (s)
import os
import subprocess
import tempfile

import modal

MODEL = "nvidia/parakeet-tdt-0.6b-v3"
app = modal.App(os.environ.get("RAEA_WORDS_APP", "raea-words"))
# the weights once, in the models volume the farm already keeps
models = modal.Volume.from_name("raea-models", create_if_missing=True, version=2)
image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("nemo_toolkit[asr]==2.7.3", "numpy<2.3")
    .env({"HF_HOME": "/models/hf", "TOKENIZERS_PARALLELISM": "false"})
    .add_local_python_source("words_edges")
)
align_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("qwen-asr==0.0.6", "torch==2.6.0", "torchaudio==2.6.0")
    .env({"HF_HOME": "/models/hf"})
)
# the aligner's languages, by the ISO code a caller gives
ALIGNS = {"en": "English", "zh": "Chinese", "yue": "Cantonese", "fr": "French", "de": "German", "it": "Italian", "ja": "Japanese", "ko": "Korean", "pt": "Portuguese", "ru": "Russian", "es": "Spanish"}


# 12-05, run 8: three projects' 8-at-once transcriptions queued on 2 of each, and Elfster's 51 takes took 6.5 minutes
# (its wait for them ran past the fetch step's 4). Hear 4 and Align 3 hold 7 of the account's 10 GPUs at a run's start,
# before its renders, which draw on CPUs and use the GPUs only for each cut's first frame
@app.cls(gpu="L4", image=align_image, volumes={"/models": models}, timeout=900, max_containers=3, scaledown_window=60)
class Align:
    @modal.enter()
    def load(self):
        import torch
        from qwen_asr import Qwen3ForcedAligner

        self.m = Qwen3ForcedAligner.from_pretrained("Qwen/Qwen3-ForcedAligner-0.6B", dtype=torch.bfloat16, device_map="cuda:0")
        models.commit()

    @modal.method()
    def align(self, pcm: bytes, text: str, language: str) -> list:
        import numpy as np

        x = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
        r = self.m.align(audio=(x, 16000), text=text, language=language)[0]
        return [{"text": u.text, "start": float(u.start_time), "end": float(u.end_time)} for u in r]


def aligned(heard: list, got: list) -> "list | None":
    """the heard words (their spelling and punctuation) on the aligner's times, matched in order by their letters; a
    word the aligner split or spelt otherwise keeps Parakeet's times. None if under 80% of the words matched"""
    import difflib
    import re

    key = lambda t: re.sub(r"[^\w]", "", t.lower())
    got = [g for g in got if key(g["text"])]
    sm = difflib.SequenceMatcher(None, [key(h["text"]) for h in heard], [key(g["text"]) for g in got], autojunk=False)
    out = [dict(h) for h in heard]
    n = 0
    for a, b, size in sm.get_matching_blocks():
        for k in range(size):
            g = got[b + k]
            out[a + k].update(start=g["start"], end=max(g["end"], g["start"] + 0.02))
            n += 1
    return out if heard and n / len(heard) >= 0.8 else None


# full attention holds about this much sound on a T4; longer pieces read with local attention (NeMo's own advice)
FULL_S = 180


@app.cls(gpu="T4", image=image, volumes={"/models": models}, timeout=900, max_containers=4, scaledown_window=60)
class Hear:
    @modal.enter()
    def load(self):
        import nemo.collections.asr as asr

        self.m = asr.models.ASRModel.from_pretrained(MODEL)
        self.m.eval()
        self.local = False
        models.commit()

    def attention(self, local: bool):
        if local != self.local:
            self.m.change_attention_model("rel_pos_local_attn", [256, 256]) if local else self.m.change_attention_model("rel_pos")
            self.local = local

    @modal.method()
    def words(self, sound: bytes, language: str = "") -> dict:
        import numpy as np
        import words_edges

        with tempfile.TemporaryDirectory() as d:
            src, wav = f"{d}/in", f"{d}/in.wav"
            open(src, "wb").write(sound)
            r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], capture_output=True, text=True)
            if r.returncode:
                raise ValueError(f"the sound couldn't be read: {r.stderr.strip()[-300:]}")
            pcm = np.fromfile(wav, dtype=np.int16, offset=44).astype(np.float32) / 32768
            duration = len(pcm) / 16000
            self.attention(duration > FULL_S)
            h = self.m.transcribe([wav], timestamps=True, batch_size=1, verbose=False)[0]
        heard = [{"text": w["word"].strip(), "start": float(w["start"]), "end": float(w["end"])} for w in (h.timestamp or {}).get("word", []) if w.get("word", "").strip()]
        model = MODEL
        # timed by the aligner where it knows the language (English when none is given and the words read as Latin)
        lang = ALIGNS.get(language.lower()[:3].rstrip("-_")) or ALIGNS.get(language.lower()[:2]) or ("English" if not language and heard and all(ord(c) < 0x250 for c in h.text) else None)
        if lang and heard:
            try:
                got = aligned(heard, Align().align.remote((pcm * 32768).clip(-32768, 32767).astype(np.int16).tobytes(), " ".join(w["text"] for w in heard), lang))
                if got:
                    heard, model = got, f"{MODEL}+Qwen/Qwen3-ForcedAligner-0.6B"
                else:
                    print("words: the aligner's words didn't pair with Parakeet's, so Parakeet's times stand", flush=True)
            except Exception as e:
                print(f"words: the aligner failed, so Parakeet's times stand: {str(e)[-300:]}", flush=True)
        words = words_edges.edges(heard, words_edges.levels(pcm, 16000))
        return {"model": model, "duration": duration, "text": h.text, "words": words}
