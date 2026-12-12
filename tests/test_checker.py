import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from checker import probe as p
from checker import run as r

HAS_FFMPEG = shutil.which("ffmpeg") and shutil.which("ffprobe")


class Parsers(unittest.TestCase):
    def test_pls(self):
        self.assertEqual(p.parse_pls("[playlist]\nNumberOfEntries=1\nFile1=https://a.example.org/x\n"),
                         "https://a.example.org/x")

    def test_hls_master_and_media(self):
        master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.5"\nlow.m3u8\n' \
                 '#EXT-X-STREAM-INF:BANDWIDTH=192000\nhigh.m3u8\n'
        kind, items = p.parse_m3u(master, "https://a.example.org/live/index.m3u8")
        self.assertEqual(kind, "master")
        self.assertEqual(items[0], (64000, "mp4a.40.5", "https://a.example.org/live/low.m3u8"))
        kind, items = p.parse_m3u("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n", "https://a.example.org/l/")
        self.assertEqual((kind, items), ("media", ["https://a.example.org/l/seg1.ts"]))

    def test_icy_metadata(self):
        meta = b"StreamTitle='Artist - Song';"
        meta += b"\0" * (-len(meta) % 16)
        body = b"a" * 8 + bytes([len(meta) // 16]) + meta + b"b" * 8
        self.assertTrue(p.icy_title_present(body, 8))
        self.assertEqual(p.strip_icy(body, 8), b"a" * 8 + b"b" * 8)
        empty = b"a" * 8 + bytes([2]) + b"StreamTitle='';".ljust(32, b"\0")
        self.assertFalse(p.icy_title_present(empty, 8))
        self.assertIsNone(p.icy_title_present(b"a" * 4, 8))

    def test_nested_master_playlist_is_followed_without_crash(self):
        master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000\nnext.m3u8\n"
        kind, items = p.parse_m3u(master, "https://a.example.org/x/index.m3u8")
        self.assertEqual(kind, "master")
        self.assertEqual(items[0][2], "https://a.example.org/x/next.m3u8")

    def test_one_failing_stream_does_not_stop_the_pass(self):
        streams = [{"id": "sm_a", "url": "https://a.example.org/x", "shard": "FR"},
                   {"id": "sm_b", "url": "https://b.example.org/y", "shard": "FR"}]

        def prober(url):
            if "a.example" in url:
                raise AttributeError("bug")
            return {"ok": True}
        results = r.check_all(streams, workers=2, prober=prober)
        self.assertEqual(results["sm_a"], {"ok": False, "error": "probe_error"})
        self.assertTrue(results["sm_b"]["ok"])

    def test_adts_core_reveals_implicit_he_aac(self):
        def frame(index, channels, length=20):
            h = bytes([0xFF, 0xF1, (1 << 6) | (index << 2) | (channels >> 2), ((channels & 3) << 6) | (length >> 11),
                       (length >> 3) & 0xFF, ((length & 7) << 5) | 0x1F, 0xFC])
            return h + bytes(length - 7)
        stream = b"junk" + frame(7, 2) * 4  # 22050 Hz core, stereo
        self.assertEqual(p.adts_core(stream), (22050, 2))
        self.assertIsNone(p.adts_core(b"\xff\xf1" + bytes(40)))
        info = {"codec": "aac", "profile": "LC", "sample_rate": 44100, "channels": 2, "core_rate": 22050, "core_channels": 1}
        self.assertEqual(p.codec_name(info), "he-aac-v2")

    def test_codec_names(self):
        self.assertEqual(p.codec_name({"codec": "aac", "profile": "HE-AAC"}), "he-aac")
        self.assertEqual(p.codec_name({"codec": "aac", "profile": "HE-AACv2"}), "he-aac-v2")
        self.assertEqual(p.codec_name({"codec": "aac", "profile": "LC"}), "aac")
        self.assertIsNone(p.codec_name({"codec": "pcm_s16le"}))

    def test_private_addresses_are_refused(self):
        for url in ("http://127.0.0.1:8000/x", "http://localhost/x", "http://[::1]/x", "http://10.0.0.1/x"):
            self.assertEqual(p.probe(url)["error"], "private_address", url)


class Resolver(unittest.TestCase):
    def setUp(self):
        self.saved = (p.RESOLVER, p._doh)
        p.RESOLVER = "doh"

    def tearDown(self):
        p.RESOLVER, p._doh = self.saved

    def answer(self, ips):
        p._doh = lambda host: ips

    def test_public_resolver_answers_are_still_checked(self):
        self.answer(["10.1.2.3"])
        self.assertEqual(p.probe("https://a.example.org/x")["error"], "private_address")
        self.answer(["0.0.0.0"])
        self.assertEqual(p.probe("https://a.example.org/x")["error"], "blocked_locally")
        self.answer(["203.0.113.5", "::ffff:127.0.0.1"])
        self.assertEqual(p.probe("https://a.example.org/x")["error"], "private_address")

    def test_ip_literals_skip_the_resolver(self):
        self.answer(["203.0.113.5"])
        self.assertEqual(p.probe("http://127.0.0.1/x")["error"], "private_address")


class Health(unittest.TestCase):
    def step(self, history, day, ok, error="connect"):
        streams = [{"id": "sm_a", "url": "https://a.example.org/x", "shard": "FR"}]
        result = {"ok": True, "codec": "mp3", "ttfb_ms": 300} if ok else {"ok": False, "error": error}
        return r.update(history, streams, {"sm_a": result}, day)["sm_a"]

    def test_dead_only_after_three_days(self):
        history = {}
        self.assertEqual(self.step(history, "2026-11-01", True)["state"], "ok")
        self.assertEqual(self.step(history, "2026-11-02", False)["state"], "failing")
        self.assertEqual(self.step(history, "2026-11-02", False)["state"], "failing")  # same day twice
        self.assertEqual(self.step(history, "2026-11-03", False)["state"], "failing")
        dead = self.step(history, "2026-11-04", False)
        self.assertEqual((dead["state"], dead["last_ok_at"], dead["codec"]), ("dead", "2026-11-01", "mp3"))
        self.assertEqual(self.step(history, "2026-11-05", True)["state"], "ok")

    def test_locally_blocked_domain_is_not_a_failure(self):
        history = {}
        self.step(history, "2026-11-01", True)
        for day in ("2026-11-02", "2026-11-03", "2026-11-04"):
            record = self.step(history, day, False, error="blocked_locally")
        self.assertEqual((record["state"], record["checked_at"]), ("ok", "2026-11-01"))

    def test_daily_pass_takes_failing_streams_and_dead_comes_on_the_third_day(self):
        streams = [{"id": "sm_a", "url": "https://a.example.org/x", "shard": "FR"},
                   {"id": "sm_b", "url": "https://b.example.org/y", "shard": "FR"}]
        history = {}
        r.update(history, streams, {"sm_a": {"ok": False, "error": "connect"}, "sm_b": {"ok": True}}, "2026-11-08")
        self.assertEqual([s["id"] for s in r.failing(streams, history)], ["sm_a"])
        for day in ("2026-11-09", "2026-11-10"):
            record = r.update(history, streams, {"sm_a": {"ok": False, "error": "connect"}}, day)["sm_a"]
        self.assertEqual(record["state"], "dead")
        self.assertEqual(r.update(history, streams, {}, "2026-11-10")["sm_b"]["state"], "ok")

    def test_unchecked_stream_keeps_its_state_and_gone_stream_is_forgotten(self):
        history = {"sm_gone": {"runs": []}}
        self.step(history, "2026-11-01", True)
        streams = [{"id": "sm_a", "url": "https://a.example.org/x", "shard": "FR"}]
        self.assertEqual(r.update(history, streams, {}, "2026-11-02")["sm_a"]["state"], "ok")
        self.assertNotIn("sm_gone", history)


class Handler(BaseHTTPRequestHandler):
    audio = b""

    def do_GET(self):
        if self.path == "/moved":
            self.send_response(302)
            self.send_header("Location", "/live.pls")
            self.end_headers()
        elif self.path == "/live.pls":
            port = self.server.server_address[1]
            body = f"[playlist]\nFile1=http://127.0.0.1:{port}/live\n".encode()
            self.send_response(200)
            self.send_header("Content-Type", "audio/x-scpls")
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/slow":
            import time
            self.wfile.write(b"HTTP/1.0 200 OK\r\n")
            for _ in range(30):
                self.wfile.write(b"X")
                self.wfile.flush()
                time.sleep(0.5)
        elif self.path == "/live":
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("icy-br", "128")
            self.end_headers()
            self.wfile.write(self.audio)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, *args):
        pass


@unittest.skipUnless(HAS_FFMPEG, "ffmpeg is not installed")
class EndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = Path(tempfile.mkdtemp())
        out = tmp / "tone.mp3"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                        "-ac", "2", "-b:a", "128k", str(out)], check=True)
        Handler.audio = out.read_bytes()
        shutil.rmtree(tmp)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def test_redirect_then_playlist_then_audio(self):
        result = p.probe(self.base + "/moved", allow_private=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["codec"], result["playlist"], result["redirects"]), ("mp3", "pls", 1))
        self.assertEqual(result["channels"], 2)

    def test_http_error(self):
        result = p.probe(self.base + "/nothing", allow_private=True)
        self.assertEqual((result["ok"], result["error"]), (False, "http_error"))

    def test_a_slow_server_cannot_hold_the_probe(self):
        import time
        saved = p.PROBE_DEADLINE
        p.PROBE_DEADLINE = 2.0
        try:
            started = time.monotonic()
            result = p.probe(self.base + "/slow", allow_private=True)
            self.assertLess(time.monotonic() - started, 4)
            self.assertIn(result["error"], ("timeout", "read_timeout"))
        finally:
            p.PROBE_DEADLINE = saved

    def test_local_server_is_refused_by_default(self):
        self.assertEqual(p.probe(self.base + "/live")["error"], "private_address")


class Queue(unittest.TestCase):
    def setUp(self):
        from checker import queue
        self.queue = queue
        self.index = {"icecast.radiofrance.fr/fip-hifi.aac": "st_ov2zc5iv2saqhv4kvf4uf7p5le"}

    def proposal(self, *urls):
        return {"id": "pr_x", "name": "Radio", "streams": list(urls)}

    def test_known_stream_is_a_duplicate(self):
        decision = self.queue.decide(self.proposal("http://icecast.radiofrance.fr/fip-hifi.aac"), self.index,
                                     lambda url: self.fail("no probe for a known stream"))
        self.assertEqual(decision, {"status": "duplicate", "station": "st_ov2zc5iv2saqhv4kvf4uf7p5le"})

    def test_playing_streams_are_published_with_their_measures(self):
        results = {"https://a.example.org/ok": {"ok": True, "codec": "he-aac", "bitrate_kbps": 64, "hls": True},
                   "https://a.example.org/dead": {"ok": False, "error": "connect"}}
        decision = self.queue.decide(self.proposal(*results), {}, results.get)
        self.assertEqual(decision, {"status": "published", "streams": [
            {"url": "https://a.example.org/ok", "protocol": "hls", "codec": "he-aac", "bitrate_kbps": 64}]})

    def test_nothing_playing_is_rejected_with_a_reason(self):
        decision = self.queue.decide(self.proposal("https://a.example.org/x"), {}, lambda url: {"ok": False, "error": "not_audio"})
        self.assertEqual(decision, {"status": "rejected", "reason": "not_audio"})
        decision = self.queue.decide(self.proposal("https://a.example.org/x"), {}, lambda url: {"ok": False, "error": "timeout"})
        self.assertEqual(decision, {"status": "rejected", "reason": "stream_unreachable"})

    def test_a_local_resolver_problem_retries_later(self):
        decision = self.queue.decide(self.proposal("https://a.example.org/x"), {}, lambda url: {"ok": False, "error": "dns_resolver"})
        self.assertEqual(decision, {"status": "pending"})


class Fingerprint(unittest.TestCase):
    def setUp(self):
        import random
        from checker import fingerprint as f
        self.f = f
        rng = random.Random(7)
        self.sound = [rng.getrandbits(32) for _ in range(900)]
        self.other = [rng.getrandbits(32) for _ in range(900)]

    def test_same_sound_with_a_delay_matches(self):
        a = self.sound[100:600]
        b = self.sound[300:800]  # About 25 s later.
        self.assertGreater(self.f.similarity(a, b), 0.99)

    def test_different_sound_does_not_match(self):
        self.assertLess(self.f.similarity(self.sound[:500], self.other[:500]), self.f.SAME_SOUND)

    def test_noise_on_the_same_sound_still_matches(self):
        import random
        rng = random.Random(3)
        noisy = [x ^ (1 << rng.randrange(32)) ^ (1 << rng.randrange(32)) for x in self.sound[:500]]
        self.assertGreater(self.f.similarity(self.sound[:500], noisy), 0.9)

    def test_verdicts_need_three_rounds_at_different_hours(self):
        from datetime import datetime, timezone
        r = lambda at, same: {"at": at, "same": same}
        self.assertEqual(self.f.verdict([r("2026-11-08T02:00+00:00", True)] * 2), "pending")
        self.assertEqual(self.f.verdict([r("x", True)] * 3), "same")
        self.assertEqual(self.f.verdict([r("x", True), r("x", False), r("x", True)]), "shared")
        self.assertEqual(self.f.verdict([r("x", False)] * 3), "different")
        rounds = [r("2026-11-08T02:00+00:00", True)]
        self.assertFalse(self.f.due(rounds, datetime(2026, 11, 8, 20, tzinfo=timezone.utc)))  # same day
        self.assertFalse(self.f.due(rounds, datetime(2026, 11, 9, 3, tzinfo=timezone.utc)))  # same hours
        self.assertTrue(self.f.due(rounds, datetime(2026, 11, 9, 14, tzinfo=timezone.utc)))

    def test_compare_uses_both_captures(self):
        pair = (("st_a", "https://a.example.org/x"), ("st_b", "https://b.example.org/y"))
        prints = {b"A": self.sound[:500], b"B": self.sound[50:550], b"C": self.other[:500], b"": []}
        audio = {"https://a.example.org/x": b"A", "https://b.example.org/y": b"B"}
        self.assertTrue(self.f.compare(pair, audio.get, prints.get))
        audio["https://b.example.org/y"] = b"C"
        self.assertFalse(self.f.compare(pair, audio.get, prints.get))
        audio["https://b.example.org/y"] = b""
        self.assertIsNone(self.f.compare(pair, audio.get, prints.get))

    def stations(self, root, count):
        import gzip
        import json
        folder = root / "v1" / "stations"
        folder.mkdir(parents=True)
        with gzip.open(folder / "fr.ndjson.gz", "wt", encoding="utf-8") as handle:
            for i in range(count):
                for side in "ab":
                    handle.write(json.dumps({"id": f"st_{i}{side}", "name": f"Radio {chr(65 + i)}", "status": "active",
                                             "streams": [{"url": f"https://{side}.example.org/{i}"}]}) + "\n")

    def test_a_spent_budget_keeps_the_pairs_already_done(self):
        import json
        from datetime import datetime, timezone
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.stations(root, 5)
            clock = [0.0]
            heard = []

            def capturer(url):
                heard.append(url)
                clock[0] += 50  # Each capture moves the clock: the budget runs out after two pairs.
                return b"A"

            state_path, out_path = root / "state.json", root / "out.json"
            saves = []
            now = datetime(2026, 11, 9, 2, 30, tzinfo=timezone.utc)
            self.f.run(root, {}, 2000, workers=1, capturer=capturer, fingerprinter=lambda a: self.sound[:500], now=now,
                       deadline=150, clock=lambda: clock[0],
                       save=lambda s: saves.append(dict(s)) or self.f.save(s, state_path, out_path))
            self.assertEqual(len(heard), 4)  # Two pairs, then no new pair is started.
            self.assertTrue(saves)  # Saved while running, not only at the end.
            state = json.loads(state_path.read_text())
            self.assertEqual(sorted(state), ["st_0a|st_0b", "st_1a|st_1b"])
            self.assertEqual(json.loads(out_path.read_text()), {"same": [], "shared": []})
            self.assertFalse(list(root.glob("*.tmp")))

            # A second run in the same slot compares only the pairs that were not done.
            heard.clear()
            found = self.f.run(root, state, 2000, workers=1, capturer=lambda url: heard.append(url) or b"A",
                               fingerprinter=lambda a: self.sound[:500], now=now.replace(minute=50))
            self.assertEqual(sorted(heard), sorted(f"https://{s}.example.org/{i}" for i in (2, 3, 4) for s in "ab"))
            self.assertEqual(len(found), 5)
            self.assertTrue(all(len(rounds) == 1 for rounds in state.values()))

    def test_main_writes_both_files_even_when_the_run_fails(self):
        import json
        import sys
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path, out_path = root / "state.json", root / "out.json"
            argv = ["fingerprint", "--data", str(root), "--state", str(state_path), "--out", str(out_path)]
            with mock.patch.object(sys, "argv", argv), mock.patch.object(self.f, "run", side_effect=RuntimeError), \
                    mock.patch.object(p, "RESOLVER", p.RESOLVER):  # main() switches the resolver to DoH.
                with self.assertRaises(RuntimeError):
                    self.f.main()
            self.assertEqual(json.loads(state_path.read_text()), {})
            self.assertEqual(json.loads(out_path.read_text()), {"same": [], "shared": []})
