import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from release import release_metadata


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.remote = self.root / "remote"
        self.checkout = self.root / "checkout"
        self.run_git("init", "--bare", str(self.remote), cwd=self.root)
        self.run_git("clone", str(self.remote), str(self.checkout), cwd=self.root)
        self.run_git("config", "user.name", "Release Fixture")
        self.run_git("config", "user.email", "release@example.test")
        self.run_git("checkout", "-b", "android")
        self.run_git("commit", "--allow-empty", "-m", "initial")
        self.sha = self.run_git("rev-parse", "HEAD")
        self.run_git("tag", "-a", "push-relay-v1.2.3", "-m", "release")
        self.run_git("tag", "v1.2.3")
        self.run_git("push", "origin", "android", "--tags")
        self.env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF_TYPE": "tag",
                    "GITHUB_REPOSITORY": "yongman/multica", "PUSH_RELEASE_ENABLED": "true",
                    "GITHUB_REF": "refs/tags/push-relay-v1.2.3", "GITHUB_SHA": self.sha}
        previous = Path.cwd()
        os.chdir(self.checkout)
        self.addCleanup(os.chdir, previous)

    def run_git(self, *args, cwd=None):
        return subprocess.check_output(["git", *args], cwd=cwd or self.checkout,
                                       text=True, stderr=subprocess.DEVNULL).strip()

    def test_version_source_and_registry_mapping(self):
        result = release_metadata(self.env)
        self.assertEqual(result["version"], "v1.2.3")
        self.assertEqual(result["source"], self.sha)
        self.assertEqual(result["tags"], "ghcr.io/yongman/multica-push-relay:push-relay-v1.2.3,"
                         f"ghcr.io/yongman/multica-push-relay:sha-{self.sha}")

    def test_untrusted_events_forks_and_unapproved_configuration_fail_before_fetch(self):
        for override in ({"GITHUB_EVENT_NAME": "pull_request"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"},
                         {"GITHUB_REF_TYPE": "branch"}, {"GITHUB_REPOSITORY": "other/multica"},
                         {"PUSH_RELEASE_ENABLED": ""}, {"PUSH_RELEASE_ENABLED": "false"}):
            with self.subTest(override=override), patch("release.git") as git:
                with self.assertRaises(ValueError):
                    release_metadata({**self.env, **override})
                git.assert_not_called()

    def test_malformed_tags_fail_before_fetch(self):
        for tag in ("v1.2.3", "push-relay-v01.2.3", "push-relay-v1.2.3-rc.1", "push-relay-v1.2.3+build", "push-relay-v2100.1.1", "push-relay-v1.1000.0",
                    "push-relay-v1.2.3/other", "v1.2.3\nextra", "v1.2.3;echo injected"):
            with self.subTest(tag=tag), patch("release.git") as git:
                with self.assertRaises(ValueError):
                    release_metadata({**self.env, "GITHUB_REF": f"refs/tags/{tag}"})
                git.assert_not_called()

    def test_wrong_checkout_rejected(self):
        with self.assertRaises(ValueError):
            release_metadata({**self.env, "GITHUB_SHA": "0" * 40})

    def test_moved_deleted_and_off_branch_tags_rejected(self):
        self.run_git("checkout", "--orphan", "unreviewed")
        self.run_git("commit", "--allow-empty", "-m", "unreviewed")
        other = self.run_git("rev-parse", "HEAD")
        self.run_git("tag", "-f", "push-relay-v1.2.3", other)
        self.run_git("push", "--force", "origin", "refs/tags/push-relay-v1.2.3")
        with self.assertRaises(subprocess.CalledProcessError):
            release_metadata({**self.env, "GITHUB_SHA": other})
        self.run_git("checkout", "--detach", self.sha)
        with self.assertRaises(ValueError):
            release_metadata(self.env)
        self.run_git("push", "origin", ":refs/tags/push-relay-v1.2.3")
        with self.assertRaises(subprocess.CalledProcessError):
            release_metadata(self.env)


if __name__ == "__main__":
    unittest.main()
