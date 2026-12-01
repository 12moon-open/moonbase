"""Last.fm data is relayed by the API and never published. Nothing that builds or ships the dataset may read it."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLISHING = ["pipeline", "deploy", "checker", "tools"]
FORBIDDEN = re.compile(r"last\.?fm|audioscrobbler|popularity|listenbrainz", re.IGNORECASE)


def sources():
    for folder in PUBLISHING:
        for path in sorted((ROOT / folder).rglob("*")):
            if path.is_file() and path.suffix in (".py", ".sh", ".json", ".toml", ".yml", ".yaml", ".sql"):
                yield path


class PopularityStaysPrivate(unittest.TestCase):
    def test_publishing_code_never_mentions_the_relay(self):
        for path in sources():
            with self.subTest(str(path.relative_to(ROOT))):
                self.assertIsNone(FORBIDDEN.search(path.read_text(errors="replace")))

    def test_publishing_code_reads_only_public_exports(self):
        # Every route the publishing code names is on this list. A new one is added here on purpose.
        allowed = (
            "/v1/contributions/stations", "/v1/edits", "/v1/links/release-matches", "/v1/measures/streams",
            "/v1/admin/station-proposals", "/v1/health/", "/v1/cases/", "/v1/now-playing/",
        )
        for path in sources():
            for route in re.findall(r"/v1/[a-z0-9/_-]+", path.read_text(errors="replace")):
                with self.subTest(f"{path.name} {route}"):
                    self.assertTrue(route.startswith(allowed), route)
                    self.assertFalse(route.startswith("/v1/popularity"))

    def test_private_tables_live_only_in_the_relay(self):
        api = ROOT / "api" / "src"
        for path in sorted(api.glob("*.js")):
            if path.name == "popularity.js":
                continue
            with self.subTest(path.name):
                self.assertNotRegex(path.read_text(), r"lastfm_entries|listenbrainz_entries|popularity_")


if __name__ == "__main__":
    unittest.main()
