import json
import os
from pathlib import Path
import subprocess
import sys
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
                    "PUSH_RELAY_DOCKERHUB_REPO": "fixtureaccount/multica-push-relay",
                    "DOCKERHUB_USERNAME": "fixtureaccount", "DOCKERHUB_TOKEN": "synthetic-token",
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
        self.assertEqual(result["image"], "docker.io/fixtureaccount/multica-push-relay")
        self.assertEqual(result["tags"], "docker.io/fixtureaccount/multica-push-relay:push-relay-v1.2.3,"
                         f"docker.io/fixtureaccount/multica-push-relay:sha-{self.sha}")
        self.assertNotIn(self.env["DOCKERHUB_TOKEN"], str(result))

    def test_explicit_docker_io_prefix_normalizes_to_same_image(self):
        expected = release_metadata(self.env)
        self.assertEqual(release_metadata({**self.env, "PUSH_RELAY_DOCKERHUB_REPO":
                                          "docker.io/fixtureaccount/multica-push-relay"}), expected)

    def test_cli_emits_only_public_dockerhub_metadata(self):
        script = Path(__file__).with_name("release.py").resolve()
        output = self.root / "outputs"
        result = subprocess.run([sys.executable, str(script)],
                                env={**self.env, "GITHUB_OUTPUT": str(output)}, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        metadata = json.loads(result.stdout)
        self.assertEqual(metadata["image"], "docker.io/fixtureaccount/multica-push-relay")
        self.assertEqual(metadata["source"], self.sha)
        self.assertIn(f"tags={metadata['tags']}\n", output.read_text())
        self.assertNotIn("synthetic-token", result.stdout + result.stderr + output.read_text())

    def test_invalid_or_unapproved_repository_rejected_before_git(self):
        for repository in ("", "multica-push-relay", "ghcr.io/fixtureaccount/relay",
                           "index.docker.io/fixtureaccount/relay", "https://docker.io/fixtureaccount/relay",
                           "docker.io/fixtureaccount/relay:latest", "fixtureaccount/relay@sha256:abc",
                           "fixtureaccount/nested/relay", "otheraccount/relay", "Fixtureaccount/relay",
                           "fixtureaccount/Relay", "fixtureaccount/.relay", "fixtureaccount/relay-",
                           " fixtureaccount/relay", "fixtureaccount/relay\n", "fixtureaccount/relay;echo injected",
                           "fixtureaccount/relay\nimage=other", "fixtureaccount/" + "r" * 256,
                           "docker.io/docker.io/fixtureaccount/relay"):
            with self.subTest(repository=repository), patch("release.git") as git:
                with self.assertRaises(ValueError):
                    release_metadata({**self.env, "PUSH_RELAY_DOCKERHUB_REPO": repository})
                git.assert_not_called()

    def test_missing_or_invalid_credentials_rejected_without_leaking_or_outputs(self):
        script = Path(__file__).with_name("release.py").resolve()
        output = self.root / "outputs"
        for key, values in (("DOCKERHUB_USERNAME", (None, "", "otheraccount", "Fixtureaccount", "fixtureaccount\n")),
                            ("DOCKERHUB_TOKEN", (None, "", " ", "synthetic-token\n", "synthetic-token\x7f"))):
            for value in values:
                env = {**self.env, "GITHUB_OUTPUT": str(output)}
                if value is None:
                    env.pop(key)
                else:
                    env[key] = value
                with self.subTest(key=key, value=value), patch("release.git") as git:
                    with self.assertRaises(ValueError) as error:
                        release_metadata(env)
                    self.assertNotIn("synthetic-token", str(error.exception))
                    git.assert_not_called()
                    result = subprocess.run([sys.executable, str(script)], env=env, capture_output=True, text=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Relay release refused:", result.stderr)
                    self.assertNotIn("synthetic-token", result.stdout + result.stderr)
                    self.assertFalse(output.exists())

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
