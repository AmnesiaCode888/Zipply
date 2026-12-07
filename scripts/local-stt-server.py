"""Local OpenAI-compatible Speech-to-Text HTTP sidecar using faster-whisper (CUDA/CPU)."""
import argparse
import base64
import email.parser
import email.policy
import hmac
import io
import json
import os
import re
import shutil
import sys
import threading
import time
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_AUDIO_REQUEST_BYTES = 50 * 1024 * 1024

ONNX_ASR_MODELS = {
    "gigaam-v4": "gigaam-v4-e2e-rnnt",
    "gigaam-v4-e2e-rnnt": "gigaam-v4-e2e-rnnt",
    "gigaam-v4-e2e-ctc": "gigaam-v4-e2e-ctc",
    "gigaam-v3": "gigaam-v3-e2e-rnnt",
    "gigaam-v3-e2e-rnnt": "gigaam-v3-e2e-rnnt",
    "gigaam-v3-e2e-ctc": "gigaam-v3-e2e-ctc",
    "parakeet-v3": "nemo-parakeet-tdt-0.6b-v3",
    "nemo-parakeet-tdt-0.6b-v3": "nemo-parakeet-tdt-0.6b-v3",
}


def _add_torch_cuda_dlls():
    try:
        import torch  # type: ignore

        tlib = os.path.join(os.path.dirname(torch.__file__), "lib")
        if os.path.isdir(tlib) and hasattr(os, "add_dll_directory"):
            os.add_dll_directory(tlib)
            os.environ["PATH"] = tlib + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass


def _load_whisper(model_id: str, download_root: str):
    _add_torch_cuda_dlls()
    from faster_whisper import WhisperModel  # type: ignore

    has_cuda = False
    try:
        import torch  # type: ignore

        has_cuda = bool(torch.cuda.is_available())
    except Exception:
        has_cuda = False

    if has_cuda:
        try:
            m = WhisperModel(
                model_id,
                device="cuda",
                compute_type="int8",
                download_root=download_root,
            )
            return m, "cuda"
        except Exception as err:
            print(f"[local-stt] CUDA load failed ({err}), falling back to CPU int8", file=sys.stderr, flush=True)

    m = WhisperModel(
        model_id,
        device="cpu",
        compute_type="int8",
        download_root=download_root,
    )
    return m, "cpu"


def _parse_multipart_audio(content_type: str, raw_body: bytes):
    if any(ch in content_type for ch in ("\r", "\n", "\x00")):
        raise ValueError("invalid Content-Type header")
    header_bytes = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(header_bytes + raw_body)
    audio_bytes = None
    prompt = None
    language = None
    if msg.is_multipart():
        for part in msg.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if name == "file":
                audio_bytes = part.get_payload(decode=True)
            elif name == "prompt":
                prompt = part.get_content().strip()
            elif name == "language":
                language = part.get_content().strip()
    return audio_bytes, prompt, language


def _download_model(model_id: str, download_root: str):
    onnx_name = ONNX_ASR_MODELS.get(model_id.strip().lower())
    if onnx_name:
        from onnx_asr.loader import create_asr_resolver  # type: ignore

        target_dir = os.path.join(download_root, onnx_name)
        tmp_dir = os.path.join(download_root, f".tmp-{onnx_name}")
        if os.path.exists(tmp_dir):
            shutil.rmtree(tmp_dir, ignore_errors=True)
        os.makedirs(tmp_dir, exist_ok=True)
        print(f"DOWNLOADING onnx-asr model={onnx_name} dir={target_dir}", flush=True)
        resolver = create_asr_resolver(onnx_name, local_dir=tmp_dir, offline=False)
        resolver._download_model("int8", local_files_only=False)
        if os.path.exists(target_dir):
            shutil.rmtree(target_dir, ignore_errors=True)
        os.replace(tmp_dir, target_dir)
        print(f"DOWNLOADED onnx-asr model={onnx_name} path={target_dir}", flush=True)
        return

    from huggingface_hub import snapshot_download  # type: ignore

    print(f"DOWNLOADING model={model_id}", flush=True)
    path = snapshot_download(
        repo_id=model_id,
        cache_dir=download_root,
    )
    print(f"DOWNLOADED model={model_id} path={path}", flush=True)


def _decode_audio_float32_16k(audio_bytes: bytes):
    import numpy as np  # type: ignore
    import soundfile as sf  # type: ignore

    data, sr = sf.read(io.BytesIO(audio_bytes), dtype="float32", always_2d=False)
    if data.ndim > 1:
        data = np.mean(data, axis=1)
    if sr != 16000 and len(data) > 0:
        from scipy.signal import resample_poly  # type: ignore
        import math

        g = math.gcd(int(sr), 16000)
        data = resample_poly(data, 16000 // g, int(sr) // g).astype(np.float32)
    return np.ascontiguousarray(data, dtype=np.float32)


def _load_engine(model_id: str, download_root: str):
    _add_torch_cuda_dlls()
    onnx_name = ONNX_ASR_MODELS.get(model_id.strip().lower())
    if onnx_name:
        import onnx_asr  # type: ignore
        import onnxruntime as rt  # type: ignore

        local_dir = os.path.join(download_root, onnx_name)
        if not os.path.isdir(local_dir):
            _download_model(onnx_name, download_root)
        providers = rt.get_available_providers()
        preferred = ["CUDAExecutionProvider", "CPUExecutionProvider"] if "CUDAExecutionProvider" in providers else ["CPUExecutionProvider"]
        device = "cuda" if "CUDAExecutionProvider" in preferred else "cpu"
        model = onnx_asr.load_model(onnx_name, path=local_dir, quantization="int8", providers=preferred)
        return ("onnx-asr", model, device)

    whisper_model, device = _load_whisper(model_id, download_root)
    return ("faster-whisper", whisper_model, device)


def should_attach_hotword_decoder(engine_kind: str, model_id: str) -> bool:
    if engine_kind != "onnx-asr":
        return False
    resolved = ONNX_ASR_MODELS.get(model_id.strip().lower(), model_id.strip().lower()).lower()
    return "gigaam" in resolved and "ctc" not in resolved


class HotwordRnntDecoder:
    """Trie-separated shallow-fusion beam decoder for ONNX RNN-T (GigaAM v3/v4).

    Runs fast greedy decoding first; only when hotwords from `prompt` are absent in the
    greedy hypothesis does it explore candidate BPE hotword paths and apply a sequence-level
    completion bonus, avoiding false corruptions of ordinary words.
    """

    def __init__(self, asr):
        self.asr = asr
        raw_vocab = getattr(asr, "_vocab", None)
        self.id_to_tok: dict[int, str] = raw_vocab if isinstance(raw_vocab, dict) else {}
        self.blank = getattr(asr, "_blank_idx", None)
        self.max_sym = min(int(getattr(asr, "_max_tokens_per_step", 3)), 4)
        self.supported = (
            isinstance(raw_vocab, dict)
            and bool(self.id_to_tok)
            and self.blank is not None
            and all(hasattr(asr, attr) for attr in ("_preprocessor", "_encode", "_decode", "_create_state"))
        )
        self.tok_to_id: dict[str, int] = {v: k for k, v in self.id_to_tok.items()} if self.supported else {}

    @staticmethod
    def extract_hotwords(prompt: str | None) -> tuple[str, ...]:
        if not prompt or not prompt.strip():
            return ()
        seen = set()
        terms = []
        for raw in re.split(r"[,;\n]+", prompt):
            cleaned = re.sub(r"\s+", " ", raw.strip().strip(".!?\"'«»").strip())
            if len(cleaned) < 3 or len(cleaned) > 32 or len(cleaned.split()) > 3:
                continue
            low = cleaned.lower()
            if low in seen:
                continue
            seen.add(low)
            terms.append(cleaned)
            if len(terms) >= 14:
                break
        return tuple(terms)

    def _all_tokenizations(self, word: str, max_paths: int = 6) -> list[tuple[int, ...]]:
        res: list[tuple[int, ...]] = []

        def dfs(pos: int, path: list[int]):
            if len(res) >= max_paths:
                return
            if pos == len(word):
                res.append(tuple(path))
                return
            for end in range(len(word), pos, -1):
                tid = self.tok_to_id.get(word[pos:end])
                if tid is not None:
                    path.append(tid)
                    dfs(end, path)
                    path.pop()

        dfs(0, [])
        return res

    @lru_cache(maxsize=16)
    def _build_trie(self, hotwords: tuple[str, ...]):
        uses_sp = any("\u2581" in tok for tok in self.tok_to_id)
        boundary = "\u2581" if uses_sp else " "
        variants: set[str] = set()
        for w in hotwords:
            for form in (w, w.lower(), w.capitalize(), w.title()):
                normalized = form.replace(" ", boundary)
                variants.add(normalized)
                variants.add(boundary + normalized)
                if boundary != " ":
                    variants.add(form)
                    variants.add(" " + form)
        seqs: set[tuple[int, ...]] = set()
        for v in variants:
            for seq in self._all_tokenizations(v):
                if len(seq) >= 2:
                    seqs.add(seq)
        nodes: list[dict[int, int]] = [{}]
        is_end: list[bool] = [False]
        for seq in seqs:
            cur = 0
            for tid in seq:
                if tid not in nodes[cur]:
                    nodes[cur][tid] = len(nodes)
                    nodes.append({})
                    is_end.append(False)
                cur = nodes[cur][tid]
            is_end[cur] = True
        return tuple(nodes), tuple(is_end)

    def recognize(
        self,
        audio_f32,
        prompt: str | None = None,
        completion_bonus: float = 9.0,
        step_slack: float = 7.5,
        main_beam: int = 3,
        hw_beam: int = 5,
    ) -> str | None:
        if not self.supported or len(audio_f32) == 0 or len(audio_f32) > 16 * 16000:
            return None
        hotwords = self.extract_hotwords(prompt)
        if not hotwords:
            return None

        import numpy as np  # type: ignore

        feats, feat_lens = self.asr._preprocessor(audio_f32[None, :], np.array([len(audio_f32)], dtype=np.int64))
        enc_out, enc_lens = self.asr._encode(feats, feat_lens)
        encodings = enc_out[0]
        total_frames = int(enc_lens[0])
        if total_frames <= 0 or total_frames > 380:
            return None

        # 1) Fast exact greedy pass first
        g_toks: list[int] = []
        g_state = self.asr._create_state()
        g_score = 0.0
        t, em = 0, 0
        while t < total_frames:
            logits, step, nstate = self.asr._decode(g_toks, g_state, encodings[t])
            m = float(logits.max())
            lprobs = logits - (m + float(np.log(np.sum(np.exp(logits - m)))))
            tok = int(np.argmax(logits))
            g_score += float(lprobs[tok])
            if tok != self.blank:
                g_state = nstate
                g_toks.append(tok)
                em += 1
            if step > 0:
                t += step
                em = 0
            elif tok == self.blank or em >= self.max_sym:
                t += 1
                em = 0

        greedy_text = "".join(self.id_to_tok[x] for x in g_toks).replace("\u2581", " ").strip()
        greedy_low = greedy_text.lower()
        if any(hw.lower() in greedy_low for hw in hotwords):
            return greedy_text

        if len(audio_f32) > int(4.0 * 16000):
            return greedy_text

        nodes, is_end = self._build_trie(hotwords)
        if not nodes or not nodes[0]:
            return greedy_text

        # 2) Trie-separated beam search: completion bonus fires only upon whole-hotword finish
        beams_main = [(0.0, (), self.asr._create_state(), 0, 0)]
        beams_hw = []

        for frame_idx in range(total_frames):
            enc_t = encodings[frame_idx]
            finished_main = {}
            finished_hw = {}
            cur = [(sc, toks, st, ts, hw, 0) for (sc, toks, st, ts, hw) in (beams_main + beams_hw)]
            while cur:
                nxt_cur = {}
                for sc, toks, st, ts, hw, sym_count in cur:
                    logits, step, nst = self.asr._decode(list(toks), st, enc_t)
                    m = float(logits.max())
                    lprobs = logits - (m + float(np.log(np.sum(np.exp(logits - m)))))
                    best_lp = float(lprobs[int(np.argmax(logits))])

                    b_sc = sc + float(lprobs[self.blank])
                    dst = finished_main if ts == 0 else finished_hw
                    kb = (toks, ts)
                    if kb not in dst or b_sc > dst[kb][0]:
                        dst[kb] = (b_sc, toks, st, ts, hw)

                    cand = set(np.argsort(logits)[-2:].tolist())
                    if ts != 0:
                        cand.update(nodes[ts].keys())
                    cand.update(nodes[0].keys())
                    cand.discard(self.blank)

                    for tid in cand:
                        lp = float(lprobs[tid])
                        in_trie = (ts != 0 and tid in nodes[ts]) or (tid in nodes[0])
                        if lp < best_lp - (step_slack if in_trie else 3.5):
                            continue
                        if ts != 0 and tid in nodes[ts]:
                            nts = nodes[ts][tid]
                        elif tid in nodes[0]:
                            nts = nodes[0][tid]
                        else:
                            nts = 0
                        bonus = 0.0
                        nhw = hw
                        if is_end[nts]:
                            bonus = completion_bonus
                            nts = 0
                            nhw = hw + 1
                        nsc = sc + lp + bonus
                        ntoks = toks + (tid,)
                        if step > 0 or (sym_count + 1) >= self.max_sym:
                            target = finished_main if nts == 0 else finished_hw
                            kf = (ntoks, nts)
                            if kf not in target or nsc > target[kf][0]:
                                target[kf] = (nsc, ntoks, nst, nts, nhw)
                        else:
                            kc = (ntoks, nts)
                            if kc not in nxt_cur or nsc > nxt_cur[kc][0]:
                                nxt_cur[kc] = (nsc, ntoks, nst, nts, nhw, sym_count + 1)
                cur_list = sorted(nxt_cur.values(), key=lambda x: x[0], reverse=True)
                cur = [x for x in cur_list if x[3] == 0][:main_beam] + [x for x in cur_list if x[3] != 0][:hw_beam]
            beams_main = sorted(finished_main.values(), key=lambda x: x[0], reverse=True)[:main_beam]
            top_main_sc = beams_main[0][0] if beams_main else -1e9
            beams_hw = [
                b for b in sorted(finished_hw.values(), key=lambda x: x[0], reverse=True)
                if b[0] >= top_main_sc - 11.5
            ][:hw_beam]

        if beams_main:
            best = beams_main[0]
            score_margin = g_score - 2.0 if not greedy_text else g_score - 0.5
            if best[4] > 0 and best[0] >= score_margin:
                return "".join(self.id_to_tok[x] for x in best[1]).replace("\u2581", " ").strip()
        return greedy_text


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--model", default="deepdml/faster-whisper-large-v3-turbo-ct2")
    parser.add_argument("--download-root", default=os.environ.get("ZIPPLY_STT_MODELS_DIR", ""))
    parser.add_argument("--download-only", action="store_true")
    args = parser.parse_args()

    download_root = args.download_root or os.path.join(os.path.expanduser("~"), ".zipply", "stt-models")
    os.makedirs(download_root, exist_ok=True)

    if args.download_only:
        _download_model(args.model, download_root)
        return

    engine_kind, model, device = _load_engine(args.model, download_root)
    hotword_decoder = (
        HotwordRnntDecoder(getattr(model, "asr", None))
        if should_attach_hotword_decoder(engine_kind, args.model)
        else None
    )
    infer_lock = threading.Lock()
    auth_token = os.environ.get("ZIPPLY_STT_AUTH_TOKEN", "").strip()
    if not auth_token:
        raise RuntimeError("ZIPPLY_STT_AUTH_TOKEN is required to run local STT server securely")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *a):
            pass

        def _is_authorized(self) -> bool:
            # Block cross-origin browser CSRF requests and require per-session shared token.
            if self.headers.get("Origin"):
                self._send_json(403, {"error": "forbidden origin"})
                return False
            host_header = (self.headers.get("Host") or "").strip().lower()
            server_port = self.server.server_port
            if host_header and host_header not in {f"127.0.0.1:{server_port}", f"localhost:{server_port}"}:
                self._send_json(403, {"error": "forbidden host"})
                return False
            provided = (self.headers.get("X-Zipply-Stt-Token") or "").strip()
            if not provided or not hmac.compare_digest(provided, auth_token):
                self._send_json(401, {"error": "unauthorized"})
                return False
            return True

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if not self._is_authorized():
                return
            if self.path == "/health":
                self._send_json(200, {"ok": True, "model": args.model, "device": device})
            else:
                self._send_json(404, {"error": "not found"})

        def do_POST(self):
            if not self._is_authorized():
                return
            if not self.path.startswith("/v1/audio/transcriptions"):
                self._send_json(404, {"error": "not found"})
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "invalid Content-Length"})
                return
            if length <= 0:
                self._send_json(400, {"error": "empty request"})
                return
            if length > MAX_AUDIO_REQUEST_BYTES:
                self._send_json(413, {"error": "payload too large"})
                return
            raw = self.rfile.read(length)
            ctype = self.headers.get("Content-Type", "")

            audio_bytes = None
            prompt = None
            language = None
            try:
                if "multipart/form-data" in ctype:
                    audio_bytes, prompt, language = _parse_multipart_audio(ctype, raw)
                else:
                    body = json.loads(raw.decode("utf-8"))
                    b64 = (body.get("input_audio") or {}).get("data") or ""
                    audio_bytes = base64.b64decode(b64) if b64 else None
                    prompt = body.get("prompt")
                    language = body.get("language")
            except Exception as exc:
                self._send_json(400, {"error": f"invalid request: {exc}"})
                return

            if not audio_bytes:
                self._send_json(400, {"error": "empty audio payload"})
                return

            t0 = time.time()
            try:
                with infer_lock:
                    if engine_kind == "onnx-asr":
                        audio_f32 = _decode_audio_float32_16k(audio_bytes)
                        boosted = hotword_decoder.recognize(audio_f32, prompt=prompt) if hotword_decoder else None
                        raw_text = boosted if boosted is not None else model.recognize(audio_f32, sample_rate=16000)
                        text = str(raw_text or "").strip()
                        model_lower = args.model.lower()
                        is_ru_only_gigaam = "gigaam-v2" in model_lower or "gigaam-v3" in model_lower
                        detected_lang = "ru" if is_ru_only_gigaam else (language or None)
                    else:
                        skip_silence = False
                        try:
                            import numpy as np  # type: ignore

                            audio_f32 = _decode_audio_float32_16k(audio_bytes)
                            if len(audio_f32) == 0 or float(np.max(np.abs(audio_f32))) < 0.004:
                                skip_silence = True
                            audio_input = audio_f32
                        except Exception:
                            audio_input = io.BytesIO(audio_bytes)
                        if skip_silence:
                            text = ""
                            detected_lang = language or None
                        else:
                            segments, info = model.transcribe(
                                audio_input,
                                beam_size=5,
                                best_of=5,
                                language=language or None,
                                vad_filter=True,
                                vad_parameters={
                                    "threshold": 0.45,
                                    "min_speech_duration_ms": 140,
                                    "speech_pad_ms": 250,
                                },
                                condition_on_previous_text=False,
                                no_speech_threshold=0.55,
                                initial_prompt=prompt or None,
                            )
                            kept = [
                                seg.text.strip()
                                for seg in segments
                                if seg.text.strip()
                                and not (
                                    getattr(seg, "no_speech_prob", 0.0) > 0.62
                                    or (
                                        getattr(seg, "no_speech_prob", 0.0) > 0.45
                                        and getattr(seg, "avg_logprob", 0.0) < -0.85
                                    )
                                    or getattr(seg, "compression_ratio", 0.0) > 2.4
                                )
                            ]
                            text = " ".join(kept).strip()
                            detected_lang = getattr(info, "language", None)
                self._send_json(
                    200,
                    {
                        "text": text,
                        "language": detected_lang,
                        "duration_ms": round((time.time() - t0) * 1000, 1),
                    },
                )
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    actual_port = server.server_address[1]
    print(f"READY port={actual_port} device={device} model={args.model}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
