"""Guard: no literal AWS region id in non-test arbiter/ and service/ Python.

One region is pinned per deployment and read through ``deployment_region()``
(or ``os.environ["AWS_REGION"]`` in generated-agent code). A literal region id,
or a literal default for the region variable, silently points Bedrock at a
region the deployment does not run in.

The only allowlisted literals are the prefix tables in the two mirrored
``region.py`` files, which map a region family to an inference-profile prefix.
"""
import os
import re

_REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_SCAN_ROOTS = ("arbiter", "service")

# AWS region ids: <geo>-<direction>-<n>, e.g. us-west-2, ap-southeast-2.
_REGION_ID = re.compile(
    r"\b(?:us|eu|ap|sa|ca|me|af|il|mx|cn)(?:-gov)?-"
    r"(?:north|south|east|west|central|northeast|southeast|northwest|southwest)-\d\b"
)

# (repo-relative path, literal) pairs. Prefix tables only.
_TABLE_FILES = ("arbiter/common/region.py", "service/agent_intake_single/region.py")
# ap-southeast-2 is the one region with its own prefix ('au'); the four US
# commercial regions are the only ones that map to 'us' (CIT-708).
_TABLE_REGIONS = (
    "ap-southeast-2",
    "us-east-1",
    "us-east-2",
    "us-west-1",
    "us-west-2",
)
_ALLOWLIST = {(path, region) for path in _TABLE_FILES for region in _TABLE_REGIONS}

_SKIP_DIRS = {"__tests__", "tests", "__pycache__", "node_modules", ".venv", "venv"}


def _is_test_file(name):
    return name.startswith("test_") or name == "conftest.py"


def _scan():
    for root in _SCAN_ROOTS:
        for dirpath, dirnames, filenames in os.walk(os.path.join(_REPO, root)):
            dirnames[:] = [d for d in dirnames if d not in _SKIP_DIRS]
            for name in filenames:
                if not name.endswith(".py") or _is_test_file(name):
                    continue
                yield os.path.join(dirpath, name)


def _violations(files):
    found = []
    for path in files:
        rel = os.path.relpath(path, _REPO).replace(os.sep, "/")
        with open(path, encoding="utf-8") as fh:
            for lineno, line in enumerate(fh, 1):
                for match in _REGION_ID.finditer(line):
                    if (rel, match.group(0)) not in _ALLOWLIST:
                        found.append(f"{rel}:{lineno}: {match.group(0)}")
    return found


def test_scan_covers_the_known_bedrock_sites():
    scanned = {os.path.relpath(p, _REPO).replace(os.sep, "/") for p in _scan()}
    for expected in (
        "arbiter/supervisor/index.py",
        "arbiter/fabricator/index.py",
        "arbiter/fabricator/manifest_proposal.py",
        "arbiter/eval_judge/index.py",
        "arbiter/common/region.py",
        "service/agent_intake_single/config.py",
    ):
        assert expected in scanned


def test_no_literal_region_ids_outside_the_prefix_tables():
    assert _violations(_scan()) == []


def test_guard_flags_a_literal_region(tmp_path):
    probe = tmp_path / "probe.py"
    probe.write_text('client = boto3.client("bedrock-runtime", region_name="us-west-2")\n')
    assert len(_violations([str(probe)])) == 1


def test_guard_flags_a_literal_default_for_the_region_variable(tmp_path):
    probe = tmp_path / "probe.py"
    probe.write_text('region = os.environ.get("AWS_REGION", "eu-central-1")\n')
    assert len(_violations([str(probe)])) == 1


def test_guard_ignores_unrelated_hyphenated_text(tmp_path):
    probe = tmp_path / "probe.py"
    probe.write_text("name = 'us-weather-report'  # not a region id\n")
    assert _violations([str(probe)]) == []


def test_allowlist_is_limited_to_the_region_prefix_tables():
    assert {rel for rel, _ in _ALLOWLIST} == {
        "arbiter/common/region.py",
        "service/agent_intake_single/region.py",
    }
