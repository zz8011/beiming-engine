"""送审页脚本（tools/make_html.py）：清单里的路径、文字、数字都是别处写来的，写错、写坏了都不能带进网页。"""
import base64
import contextlib
import html
import importlib.util
import io
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / 'tools' / 'make_html.py'
spec = importlib.util.spec_from_file_location('make_html', SCRIPT)
mh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mh)

NODE = shutil.which('node')
JPG = b'\xff\xd8\xff\xe0 a picture'
META = {'title': '片名', 'fps': 24, 'frames': 48, 'width': 640, 'height': 360, 'duration': 2}
REVIEW = {'head': [{'text': '这一版还没有人看过', 'warn': True}], 'groups': []}

# 在 node 里跑页面自己的脚本，收下它写进 innerHTML 的每一段。blank：把转义换成一律变空
RUN_PAGE = r"""
const { script, meta, blank } = JSON.parse(require('fs').readFileSync(0, 'utf8')), html = [], made = {};
const el = () => ({ style: {}, dataset: {}, children: [], paused: true, currentTime: 0.9, duration: 2, textContent: '', classList: { add() {}, remove() {} },
  appendChild(c) { this.children.push(c); }, before() {}, after() {}, addEventListener() {}, pause() {}, play: async () => {}, set innerHTML(v) { html.push(v); } });
const document = { body: el(), createElement: el, getElementById: id => (made[id] ??= Object.assign(el(), id === 'meta' ? { textContent: meta } : {})) };
require('vm').runInNewContext(blank ? script.replace(/const esc = .*/, "const esc = () => '';") : script,
  { document, matchMedia: () => ({ matches: true }), addEventListener() {}, setTimeout() {}, clearTimeout() {} });
process.stdout.write(JSON.stringify(html));
"""


def filled(text, n, review=True):
    """每一处能显示的都填上的清单：text 是文字，n 是数字。"""
    pic, item = f'data:image/png;base64,{text}', {'where': text, 'text': text, 'more': text}
    return {**{k: text for k in ('title', 'film', 'run', 'kind', 'profile', 'aigc')}, **{k: n for k in ('fps', 'width', 'height', 'duration')}, 'frames': n * n,
            'shots': [{'id': text, 'in': n, 'out': n}], 'cuts': [],
            'review': {'head': [{'text': text, 'warn': True}], 'groups': [{'title': text, 'items': [item, {**item, 'frame': n}]}], 'pairs': [{'before': pic, 'after': pic, 'caption': text}],
                       'purposes': [{'shot': text, 'was': text, 'now': text}], 'unchecked': text} if review else None}


class MakeHtmlTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='make-html-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dir = self.root / 'run'
        (self.dir / 'work').mkdir(parents=True)
        (self.dir / 'web.mp4').write_bytes(b'x')

    def make(self, **over):
        """照清单做一页 → (退出码, 页面, 报错)；没做成时页面是 None。冒出 SystemExit 以外的异常就是一大段看不懂的报错，测试直接算错。"""
        manifest, page, err = self.dir / 'work' / 'player.json', self.dir / 'player.html', io.StringIO()
        manifest.write_text(json.dumps({**META, **over}), encoding='utf-8')
        page.unlink(missing_ok=True)
        with mock.patch.object(mh, 'probe', return_value=None), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            try:
                code = mh.main([str(self.dir / 'web.mp4'), str(page), '--meta', str(manifest), '--embed', 'never'])
            except SystemExit as e:
                code = e.code
        return code, page.read_text(encoding='utf-8') if page.exists() else None, err.getvalue()

    def written(self, **over):
        code, page, err = self.make(**over)
        self.assertEqual(code, 0, err)
        return page, page.split('<script id="meta" type="application/json">')[1].split('</script>')[0]

    def test_pairs_take_only_pictures_next_to_the_page(self):
        outside, inside = self.root / 'secret.jpg', self.dir / 'work' / 'W1.jpg'
        for f in (outside, inside):
            f.write_bytes(JPG)
        (self.dir / 'work' / 'note.jpg').write_text('改了名字的文字', encoding='utf-8')
        (self.dir / 'work' / 'dir.jpg').mkdir()
        names = [str(outside), '../secret.jpg', 'work/note.jpg', 'work/dir.jpg', 'work/missing.jpg', 7]
        with contextlib.suppress(OSError, NotImplementedError):   # Windows 没开权限时建不了软链
            (self.dir / 'work' / 'leak.jpg').symlink_to(outside)
            names.append('work/leak.jpg')
        for name in names:
            for pair in ({'before': name, 'after': 'work/W1.jpg'}, {'before': 'work/W1.jpg', 'after': name}):
                with self.subTest(pair=pair):
                    code, page, err = self.make(review={**REVIEW, 'pairs': [{**pair, 'caption': 'W1'}]})
                    self.assertEqual((code, page, err.count('\n')), (2, None, 1), err)
                    self.assertIn(f'修前修后的图 {name} ', err)
        page, _ = self.written(review={**REVIEW, 'pairs': [{'before': 'work/W1.jpg', 'after': 'work/W1.jpg', 'caption': 'W1'}]})
        self.assertEqual(page.count('data:image/jpeg;base64,' + base64.b64encode(JPG).decode()), 2)

    def test_words_that_look_like_slots_stay_as_written(self):
        said = '原话里写了 __B64__、__SRCATTR__、__META__、__TITLE__、__W__、__H__'
        page, meta = self.written(title=said, review={**REVIEW, 'head': [{'text': said}]})
        self.assertEqual(json.loads(meta)['review']['head'][0]['text'], said)
        self.assertIn(f'<title>{said}</title>', page)
        self.assertNotRegex(page.replace(said, ''), r'__[A-Z0-9]+__', '页面里的空都要填上')

    def test_words_cannot_close_or_comment_out_the_script(self):
        said = '</script><script>alert(1)</script> <!--<script>'
        page, meta = self.written(title=said)
        self.assertNotRegex(meta, '[<>]')
        self.assertEqual(json.loads(meta)['title'], said)
        self.assertIn(f'<title>{html.escape(said)}</title>', page)

    def test_bad_numbers_are_refused_in_one_plain_line(self):
        nan, inf = float('nan'), float('inf')
        for key, name, code, values in (('fps', '帧率', 2, ['24', 0, -1, True, nan, inf, [24]]), ('frames', '总帧数', 2, ['48', 0, -3, 1.5, True]),
                                        ('width', '宽', 3, ['640', 0, inf]), ('width', '宽', 2, [640.5]), ('height', '高', 2, [360.0]), ('duration', '时长', 3, [nan, inf, True])):
            for value in values:
                with self.subTest(key=key, value=value):
                    got, page, err = self.make(**{key: value})
                    self.assertEqual((got, page, err.count('\n')), (code, None, 1), err)
                    self.assertIn(name, err)
        for review in ('x', [1], {'pairs': 'x'}, {'pairs': [1]}):
            with self.subTest(review=review):
                got, page, err = self.make(review=review)
                self.assertEqual((got, page, err.count('\n')), (2, None, 1), err)
                self.assertIn('review', err)
        self.assertEqual(json.loads(self.written(fps=None, frames=None)[1])['frames'], 48, '没写的照旧按时长算')

    def page_html(self, meta, blank=False):
        script = mh.HTML.split('<script>\n')[-1].split('</script>')[0]
        r = subprocess.run([NODE, '-e', RUN_PAGE], input=json.dumps({'script': script, 'meta': json.dumps(meta), 'blank': blank}), capture_output=True, text=True, encoding='utf-8', timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    @unittest.skipUnless(NODE, '缺少 node')
    def test_page_script_escapes_every_value(self):
        # 转义一律变空以后，换一套文字和数字，拼出来的网页应当一个字不变；变了，就是有个值没经过转义就拼了进去
        for review in (True, False):
            self.assertEqual(self.page_html(filled('甲', 24, review), blank=True), self.page_html(filled('乙', 7, review), blank=True))
        bad = '"><b onclick=alert(1)>&'
        for part in self.page_html(filled(bad, 24)):
            self.assertNotIn('<b onclick', part)
        self.assertIn(html.escape(bad), self.page_html(filled(bad, 24, False))[0])

    @unittest.skipUnless(NODE, '缺少 node')
    def test_page_script_shows_only_embedded_pictures(self):
        meta = filled('甲', 24)
        self.assertEqual(''.join(self.page_html(meta)).count('<img '), 2)
        for src in ('https://example.com/a.jpg', 'javascript:alert(1)', 'data:text/html,x', None):
            meta['review']['pairs'] = [{'before': src, 'after': src, 'caption': 'W1'}]
            self.assertNotIn('<img', ''.join(self.page_html(meta)), src)


if __name__ == '__main__':
    unittest.main()
