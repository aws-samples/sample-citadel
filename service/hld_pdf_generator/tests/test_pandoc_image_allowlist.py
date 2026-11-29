"""Tests for the pandoc image allowlist (SSRF / local file read hardening).

Model-produced markdown must not make pandoc fetch remote URLs or read local
files through image references. Only the diagrams the job itself rendered
(``diagram_<n>.svg`` in the working directory) may stay embedded.

The end-to-end tests need the pandoc binary and are skipped when it is absent.
The remaining tests check the filter source, the allowlist pattern and the argv
without running pandoc.
"""
import json
import os
import re
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lambda_handler import (
    IMAGE_ALLOWLIST_LUA_PATTERN,
    PANDOC_INPUT_FORMAT,
    build_pandoc_command,
    write_lua_filter,
)

HOSTILE_TARGETS = [
    'http://169.254.169.254/latest/meta-data/',
    'https://example.com/x.png',
    '/etc/passwd',
    'file:///proc/self/environ',
    '../../etc/passwd',
    'diagram_0.svg/../../etc/passwd',
    'sub/diagram_0.svg',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
]


def _lua_pattern_to_regex(pattern):
    """Translate the simple Lua pattern used for the allowlist into a regex."""
    return re.compile(pattern.replace('%d', r'\d').replace('%.', r'\.'))


@pytest.fixture()
def lua_content(tmp_path):
    with open(write_lua_filter(str(tmp_path))) as f:
        return f.read()


class TestImageAllowlistPattern:
    def test_pattern_is_anchored_at_both_ends(self):
        assert IMAGE_ALLOWLIST_LUA_PATTERN.startswith('^')
        assert IMAGE_ALLOWLIST_LUA_PATTERN.endswith('$')

    @pytest.mark.parametrize('src', ['diagram_0.svg', 'diagram_12.svg'])
    def test_job_written_diagrams_are_allowed(self, src):
        assert _lua_pattern_to_regex(IMAGE_ALLOWLIST_LUA_PATTERN).match(src)

    @pytest.mark.parametrize('src', HOSTILE_TARGETS)
    def test_everything_else_is_rejected(self, src):
        assert not _lua_pattern_to_regex(IMAGE_ALLOWLIST_LUA_PATTERN).match(src)


class TestLuaFilterImageHandler:
    def test_image_function_exists(self, lua_content):
        assert 'function Image(el)' in lua_content

    def test_filter_embeds_the_allowlist_pattern(self, lua_content):
        assert IMAGE_ALLOWLIST_LUA_PATTERN in lua_content

    def test_non_allowlisted_image_is_replaced_by_its_caption(self, lua_content):
        assert 'return el.caption' in lua_content

    def test_existing_raw_stripping_is_kept(self, lua_content):
        assert 'function RawBlock(el)' in lua_content
        assert 'function RawInline(el)' in lua_content


class TestPandocArgv:
    @pytest.fixture()
    def cmd(self, tmp_path):
        return build_pandoc_command(
            str(tmp_path / 'i.md'), str(tmp_path / 'o.pdf'),
            str(tmp_path / 'f.lua'), str(tmp_path),
        )

    def test_sandbox_flag_present(self, cmd):
        assert '--sandbox' in cmd

    def test_input_format_disables_raw_includes(self):
        assert '-raw_tex' in PANDOC_INPUT_FORMAT
        assert '-raw_html' in PANDOC_INPUT_FORMAT


@pytest.mark.skipif(shutil.which('pandoc') is None, reason='pandoc not installed')
class TestPandocEndToEnd:
    def _ast(self, tmp_path, markdown):
        (tmp_path / 'in.md').write_text(markdown)
        lua = write_lua_filter(str(tmp_path))
        out = subprocess.run(
            ['pandoc', str(tmp_path / 'in.md'), f'--from={PANDOC_INPUT_FORMAT}',
             f'--lua-filter={lua}', '--sandbox', '-t', 'json'],
            check=True, capture_output=True, text=True, timeout=60,
        ).stdout
        return json.loads(out)

    @pytest.mark.parametrize('target', [
        'http://169.254.169.254/latest/meta-data/',
        '/etc/passwd',
        'file:///proc/self/environ',
    ])
    def test_hostile_image_targets_do_not_survive(self, tmp_path, target):
        ast = self._ast(tmp_path, f'before\n\n![alt text]({target})\n\nafter\n')
        assert target not in json.dumps(ast)
        assert 'alt text' in json.dumps(ast)

    def test_hostile_image_in_metadata_does_not_survive(self, tmp_path):
        ast = self._ast(
            tmp_path,
            '---\nabstract: "![c](http://169.254.169.254/m)"\n---\n\nbody\n',
        )
        assert '169.254.169.254' not in json.dumps(ast)

    def test_job_written_diagram_is_kept(self, tmp_path):
        ast = self._ast(tmp_path, '![Diagram](diagram_0.svg)\n')
        assert 'diagram_0.svg' in json.dumps(ast)
