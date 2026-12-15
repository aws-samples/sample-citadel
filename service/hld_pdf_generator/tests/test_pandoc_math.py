"""Tests for the TeX math hardening of the PDF generator (CIT-751).

pandoc's markdown reader keeps ``tex_math_dollars`` on by default, and a Math
node reaches the LaTeX writer verbatim. ``$\\def\\x{\\x}\\x$`` in a project
document then loops inside xelatex until the job is killed. No TeX from the
document may reach xelatex except what the Lua filter itself inserts.

The end-to-end tests need the pandoc binary and are skipped when it is absent.
The other tests check the format string and the filter source without pandoc.
"""
import json
import os
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lambda_handler import PANDOC_INPUT_FORMAT, write_lua_filter

MATH_EXTENSIONS = [
    'tex_math_dollars',
    'tex_math_single_backslash',
    'tex_math_double_backslash',
]


@pytest.fixture()
def lua_content(tmp_path):
    with open(write_lua_filter(str(tmp_path))) as f:
        return f.read()


class TestMathExtensionsDisabled:
    @pytest.mark.parametrize('ext', MATH_EXTENSIONS)
    def test_math_extension_is_disabled(self, ext):
        assert f'-{ext}' in PANDOC_INPUT_FORMAT

    @pytest.mark.parametrize('ext', MATH_EXTENSIONS)
    def test_math_extension_is_never_enabled(self, ext):
        assert f'+{ext}' not in PANDOC_INPUT_FORMAT

    def test_existing_flags_are_kept(self):
        assert PANDOC_INPUT_FORMAT.startswith('markdown+hard_line_breaks')
        for flag in ('-raw_tex', '-raw_html', '-raw_attribute'):
            assert flag in PANDOC_INPUT_FORMAT


class TestLuaMathHandler:
    def test_math_function_exists(self, lua_content):
        assert 'function Math(' in lua_content

    def test_math_becomes_code_text(self, lua_content):
        assert 'pandoc.Code(el.text)' in lua_content

    def test_math_handler_never_returns_the_node(self, lua_content):
        body = lua_content.split('function Math(', 1)[1].split('\nend', 1)[0]
        assert 'return el\n' not in body + '\n'

    def test_existing_handlers_are_kept(self, lua_content):
        for name in ('RawBlock', 'RawInline', 'Image', 'Header'):
            assert f'function {name}(' in lua_content


@pytest.mark.skipif(shutil.which('pandoc') is None, reason='pandoc not installed')
class TestPandocEndToEnd:
    def _latex(self, tmp_path, markdown):
        (tmp_path / 'in.md').write_text(markdown)
        lua = write_lua_filter(str(tmp_path))
        return subprocess.run(
            ['pandoc', str(tmp_path / 'in.md'), f'--from={PANDOC_INPUT_FORMAT}',
             f'--lua-filter={lua}', '--sandbox', '-t', 'latex'],
            check=True, capture_output=True, text=True, timeout=60,
        ).stdout

    def _ast(self, tmp_path, markdown):
        (tmp_path / 'in.md').write_text(markdown)
        lua = write_lua_filter(str(tmp_path))
        return json.loads(subprocess.run(
            ['pandoc', str(tmp_path / 'in.md'), f'--from={PANDOC_INPUT_FORMAT}',
             f'--lua-filter={lua}', '--sandbox', '-t', 'json'],
            check=True, capture_output=True, text=True, timeout=60,
        ).stdout)

    @pytest.mark.parametrize('markdown', [
        '$\\def\\x{\\x}\\x$',
        '$$\\def\\x{\\x}\\x$$',
        '$\\input{lambda_handler.py}$',
        '\\(\\def\\x{\\x}\\x\\)',
        '\\\\(\\def\\x{\\x}\\x\\\\)',
    ])
    def test_tex_macros_do_not_reach_the_latex_output(self, tmp_path, markdown):
        out = self._latex(tmp_path, markdown)
        assert '\\def' not in out.replace('\\textbackslash{}def', '')
        assert '\\input' not in out.replace('\\textbackslash{}input', '')
        assert '\\(' not in out and '\\[' not in out

    def test_filter_alone_renders_math_as_escaped_text(self, tmp_path):
        # Layer 3 on its own: with the math extensions back on, the filter
        # still turns every Math node into escaped code text.
        (tmp_path / 'in.md').write_text('$\\def\\x{\\x}\\x$\n\n$$\\input{x}$$\n')
        lua = write_lua_filter(str(tmp_path))
        out = subprocess.run(
            ['pandoc', str(tmp_path / 'in.md'), '--from=markdown',
             f'--lua-filter={lua}', '-t', 'latex'],
            check=True, capture_output=True, text=True, timeout=60,
        ).stdout
        assert '\\texttt{' in out
        assert '\\(' not in out and '\\[' not in out
        assert '\\def' not in out.replace('\\textbackslash{}def', '')

    def test_no_math_node_survives(self, tmp_path):
        ast = self._ast(tmp_path, 'a $x^2$ b\n\n$$y$$\n')
        assert '"t":"Math"' not in json.dumps(ast).replace(' ', '')

    def test_dollar_amounts_stay_text(self, tmp_path):
        out = self._latex(tmp_path, 'It costs $5 and $10 today.\n')
        assert '5' in out and '10' in out
        assert '\\(' not in out

    def test_code_span_with_dollar_and_input_keeps_its_text(self, tmp_path):
        out = self._latex(tmp_path, 'text with a `$` sign and `\\input` in a code span\n')
        assert 'input' in out
