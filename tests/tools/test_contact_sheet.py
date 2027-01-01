import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'tools' / 'contact_sheet.py'
spec = importlib.util.spec_from_file_location('contact_sheet', SCRIPT)
cs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cs)

try:
    from PIL import Image, ImageDraw, ImageFont
    HAS_PIL = True
except ImportError:
    HAS_PIL = False


def picture(path):
    """读一张图就把文件关掉：Windows 上还开着的文件删不掉，临时目录收不了尾。"""
    with Image.open(path) as im:
        return im.copy()


@unittest.skipUnless(HAS_PIL, '缺少 Pillow')
class WatchSheetsTests(unittest.TestCase):
    def draw(self, tmp, sizes, even, strip, zoom=None, **more):
        files = []
        for i, size in enumerate(sizes):
            files.append(str(Path(tmp) / f'{i}.png'))
            Image.new('RGB', size, (200, 40 + 30 * i, 40)).save(files[-1])
        out = Path(tmp) / 'sheet.jpg'
        cells = [{'file': files[0], 'frame': 7}] * 3
        n = cs.watch_sheets({'sheets': [{'out': str(out), 'shot': 'S1', 'frames': [7, 7], 'code': 'AB34', 'cells': cells, 'crop': cells[0],
                                         'even': cells[:1] * even, 'strips': [{'zoom': zoom, 'cells': cells[:1] * strip}], **more}]})
        self.assertEqual(n, (1, 0))
        return picture(out)

    def test_wide_two_by_two_tall_four_in_a_row(self):
        with tempfile.TemporaryDirectory(prefix='watch-sheet-') as tmp:
            wide = self.draw(tmp, [(1920, 1080)], 8, 5)
            self.assertEqual(wide.size, (1600, 44 + 2 * (448 + 24) + 2 * (222 + 24) + 176 + 24))     # 从头到尾八格：横片一排四格
            self.assertLess(max(wide.getpixel((800, 300))), 60, '左右两格之间要有缝')
            tall = self.draw(tmp, [(540, 960)], 1, 1)     # 只有一帧的镜头：两排小格各剩一格
            self.assertEqual(tall.width, 1600)
            self.assertGreater(tall.getpixel((100, 300))[0], 150)
            self.assertLess(max(tall.getpixel((1000, tall.height - 100))), 60)

    def test_tail_adds_a_native_cell_and_zoomed_strip_shows_where(self):
        with tempfile.TemporaryDirectory(prefix='watch-zoom-') as tmp:
            # 左半红、右半蓝：只截右下那一框，连续格里只剩蓝的，第一格离变化最远的角上是整幅小图
            src = Path(tmp) / 'half.png'
            im = Image.new('RGB', (1920, 1080), (200, 0, 0))
            im.paste((0, 0, 200), (960, 0, 1920, 1080))
            im.save(src)
            cell, out = {'file': str(src), 'frame': 7}, Path(tmp) / 'z.jpg'
            zoom = {'x': 0.6, 'y': 0.6, 'side': 0.25, 'at': [0.4, 0.4]}
            cs.watch_sheets({'sheets': [{'out': str(out), 'shot': 'S1', 'frames': [0, 7], 'code': 'AB34', 'cells': [cell] * 3, 'crop': cell, 'tail': cell,
                                         'even': [], 'strips': [{'zoom': zoom, 'cells': [cell] * 5}]}]})
            sheet = picture(out)
            # 最后一张多一格：上面分成三格一排、两格一排，不比四格的高
            self.assertEqual(sheet.size, (1600, 44 + 297 + 24 + 448 + 24 + 176 + 24))
            top = sheet.height - 176
            self.assertGreater(sheet.getpixel((318 + 100, top + 80))[2], 150, '第二格只有截下来的蓝')
            self.assertGreater(sheet.getpixel((20, top + 176 - 20))[2], 150, '小图不在左下角')
            thumb = sheet.getpixel((313 - 104 + 20, top + 176 - 20))
            self.assertGreater(thumb[0], 150, f'右下角的整幅小图里左边是红的：{thumb}')

    def test_pairs_are_shrunk_to_the_same_size_first(self):
        with tempfile.TemporaryDirectory(prefix='watch-pair-') as tmp:
            a, b, out = Path(tmp) / 'a.png', Path(tmp) / 'b.png', Path(tmp) / 'pairs' / 'W1.jpg'
            fine = Image.new('RGB', (1920, 1080), (0, 0, 0))
            fine.putdata([(255, 255, 255) if x % 2 else (0, 0, 0) for _ in range(1080) for x in range(1920)])   # 一像素宽的竖条
            fine.save(a)
            Image.new('RGB', (480, 270), (90, 90, 90)).save(b)
            self.assertEqual(cs.watch_sheets({'pairs': [{'out': str(out), 'id': 'W1', 'code': 'KM48', 'left': {'file': str(a), 'frame': 12, 'strip': []}, 'right': {'file': str(b), 'frame': 20, 'strip': []},
                                                         'page': {'left': str(Path(tmp) / 'l.jpg'), 'right': str(Path(tmp) / 'r.jpg')}}]}), (0, 1))
            for name in ('l.jpg', 'r.jpg'):   # 给送审页的两张：只有画面，没有上面那行字和码
                self.assertEqual(picture(Path(tmp) / name).size, (800, 450 + 8))
            self.assertLess(abs(picture(Path(tmp) / 'r.jpg').getpixel((400, 200))[0] - 90), 6)
            im = picture(out)
            self.assertEqual(im.size, (1624, 44 + 450 + 8))
            row = [im.getpixel((x, 250))[0] for x in range(300, 340)]
            self.assertLess(max(row) - min(row), 30, '大图先缩到小图那么大：细节多的一边不占便宜')

    def test_each_side_of_a_pair_is_labelled_with_its_own_frame(self):
        with tempfile.TemporaryDirectory(prefix='watch-label-') as tmp:
            src = Path(tmp) / 'a.png'
            Image.new('RGB', (480, 270), (90, 90, 90)).save(src)

            def head(left, right):
                out = Path(tmp) / f'{left}-{right}.png'
                cs.watch_sheets({'pairs': [{'out': str(out), 'id': 'W1', 'code': 'KM48', 'left': {'file': str(src), 'frame': left}, 'right': {'file': str(src), 'frame': right}}]})
                im = picture(out)
                return [im.crop((x, 0, x + 700, 40)).tobytes() for x in (0, 812)]
            base, moved = head(12, 20), head(12, 88)
            self.assertEqual(base[0], moved[0], '右边换了帧，左边的字不该变')
            self.assertNotEqual(base[1], moved[1], '右边写的是右边那一帧')


@unittest.skipUnless(HAS_PIL, '缺少 Pillow')
class ContactSheetFontsTests(unittest.TestCase):
    def test_covers_caches_missing_glyph_per_font_size(self):
        fonts = cs.Fonts(Image, ImageDraw, ImageFont)
        fonts.paths = []

        self.assertIsNone(fonts.pick(30, '中文标题'))
        self.assertIsNone(fonts.pick(15, '工作版出片 · 档位 · 帧 · 秒'))
        self.assertIsNotNone(fonts.pick(15, 'BUILD · 24 fps'))

        fonts_rev = cs.Fonts(Image, ImageDraw, ImageFont)
        fonts_rev.paths = []
        self.assertIsNone(fonts_rev.pick(15, '工作版出片'))
        self.assertIsNone(fonts_rev.pick(30, '中文标题'))

        f30 = ImageFont.load_default(size=30)
        f15 = ImageFont.load_default(size=15)
        fonts_direct = cs.Fonts(Image, ImageDraw, ImageFont)
        self.assertFalse(fonts_direct.covers('<default>', f30, '标题'))
        self.assertFalse(fonts_direct.covers('<default>', f15, '帧数'))
        self.assertTrue(fonts_direct.covers('<default>', f15, 'ABC123'))

    def test_manifest_sheet_falls_back_to_english_without_cjk_font(self):
        with tempfile.TemporaryDirectory(prefix='contact-sheet-test-') as tmp:
            tmp_dir = Path(tmp)
            frame = tmp_dir / 'f0000.png'
            Image.new('RGB', (64, 36), (40, 80, 120)).save(frame)
            out_jpg = tmp_dir / 'contact.jpg'
            manifest = {
                'title': '测试中文标题',
                'film': 'demo-film',
                'run': 'run-01',
                'profile': 'web-1080p24',
                'kind': 'build',
                'final': False,
                'width': 64,
                'height': 36,
                'fps': 24,
                'frames': 24,
                'shots': [{'id': 'S1', 'in': 0, 'out': 24}],
                'cuts': [],
                'tiles': [{'file': str(frame), 'frame': 0, 'shot': 'S1', 'cut': False}],
                'strips': [],
                'truncatedStrips': 0,
            }
            drawn = []
            orig_text = ImageDraw.ImageDraw.text

            def record_text(draw_self, xy, text, *args, **kwargs):
                if getattr(draw_self, 'mode', None) == 'RGB':
                    drawn.append(str(text))
                return orig_text(draw_self, xy, text, *args, **kwargs)

            env = {k: v for k, v in os.environ.items() if k != 'BEIMING_CJK_FONT'}
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(cs, 'FONT_CANDIDATES', []), \
                    mock.patch.object(ImageDraw.ImageDraw, 'text', record_text):
                size = cs.manifest_sheet(out_jpg, manifest, 120)

            self.assertTrue(out_jpg.is_file())
            self.assertGreater(size[0], 0)
            self.assertGreater(size[1], 0)
            joined = '\n'.join(drawn)
            self.assertIn('demo-film', joined)
            self.assertIn('BUILD', joined)
            self.assertNotIn('测试中文标题', joined)
            self.assertNotIn('工作版出片', joined)


if __name__ == '__main__':
    unittest.main()
