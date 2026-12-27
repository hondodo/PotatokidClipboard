#!/usr/bin/env python3
"""生成 GB2312 缺失的 Big5 / Big5-HKSCS 汉字 12×12 点阵头文件（trad_font.h）。

为什么要它：设备字库是 u8g2 内置的 wqy12（只覆盖 GB2312），Big5/HKSCS 的字
（粤语常用 嘅 咗 冇 喺 嗰 啲 噉 攰 只存在于 HKSCS）一律画不出来。以前靠
「繁体转简体」绕，但粤语字转不对，所以改成直接显示繁体：这里把 GB2312 之外
的字用 Noto Sans CJK HK 渲染成 12×12 单色点阵，随固件一起烧进去，绘制时按
字符回退（见 potatokid_esp.ino 的 drawTextCN）。

用法：python3 trad_font_gen.py   （需要 Pillow、freetype2 头文件、gcc）
输出：同目录 trad_font.h
"""
import json, os, subprocess, tempfile

FONT = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
FACE = 4          # Noto Sans CJK HK（含 HKSCS 粤语字）
PX = 12           # 与 wqy12 同高
HERE = os.path.dirname(os.path.abspath(__file__))

FT_C = r'''
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ft2build.h>
#include FT_FREETYPE_H
int main(int argc, char** argv) {
  FT_Library lib; FT_Face face;
  if (FT_Init_FreeType(&lib)) return 1;
  if (FT_New_Face(lib, argv[1], atoi(argv[2]), &face)) return 1;
  FT_Set_Pixel_Sizes(face, 0, PX_PLACEHOLDER);
  unsigned cp;
  while (scanf("%x", &cp) == 1) {
    FT_UInt gi = FT_Get_Char_Index(face, cp);
    if (!gi) { printf("%04X 0\n", cp); continue; }
    if (FT_Load_Glyph(face, gi, FT_LOAD_TARGET_MONO | FT_LOAD_RENDER)) { printf("%04X 0\n", cp); continue; }
    FT_Bitmap *bm = &face->glyph->bitmap;
    int left = face->glyph->bitmap_left, top = face->glyph->bitmap_top;
    unsigned short rows[12]; memset(rows, 0, sizeof rows);
    for (int r = 0; r < (int)bm->rows; r++) {
      int box = 11 - top + r;
      if (box < 0 || box > 11) continue;
      for (int c = 0; c < (int)bm->width; c++) {
        if ((bm->buffer[r * bm->pitch + (c >> 3)] >> (7 - (c & 7))) & 1) {
          int x = left + c;
          if (x >= 0 && x < 12) rows[box] |= 1u << (11 - x);
        }
      }
    }
    printf("%04X 1", cp);
    for (int r = 0; r < 12; r++) printf(" %03X", rows[r]);
    printf("\n");
  }
  return 0;
}
'''


def charset(enc):
    s = set()
    for cp in range(0x20, 0x10000):
        try:
            chr(cp).encode(enc)
            s.add(cp)
        except Exception:
            pass
    return s


def render(cps):
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, 'ftgen.c')
        open(src, 'w').write(FT_C.replace('PX_PLACEHOLDER', str(PX)))
        exe = os.path.join(d, 'ftgen')
        subprocess.run(['gcc', '-O2', src, '-o', exe] + subprocess.run(
            ['pkg-config', '--cflags', '--libs', 'freetype2'],
            capture_output=True, text=True).stdout.split(), check=True)
        inp = '\n'.join('%x' % c for c in cps) + '\n'
        out = subprocess.run([exe, FONT, str(FACE)], input=inp,
                             capture_output=True, text=True, check=True).stdout.strip().split('\n')
    assert len(out) == len(cps), (len(out), len(cps))
    res = {}
    for line in out:
        p = line.split()
        cp = int(p[0], 16)
        assert p[1] == '1', '字体缺字 %04X' % cp
        res[cp] = [int(v, 16) for v in p[2:14]]
    return res


def xbm(rows):
    """12 行 → 每行 2 字节（低位在左），共 24 字节，正好是 u8g2.drawBitmap 的格式。"""
    b = bytearray()
    for r in rows:
        v = 0
        for x in range(12):          # 行内 bit11 = 最左像素 → 转成 XBM 的 bit0=最左
            if (r >> (11 - x)) & 1:
                v |= 1 << x
        b.append(v & 0xFF)
        b.append((v >> 8) & 0xFF)
    return bytes(b)


def main():
    gb = charset('gb2312')
    tgt = charset('big5') | charset('big5hkscs')
    cps = sorted(cp for cp in tgt - gb if 0x3400 <= cp <= 0x9FFF or 0xF900 <= cp <= 0xFAFF)
    glyphs = render(cps)
    bmp = b''.join(xbm(glyphs[c]) for c in cps)
    print('繁体回退字 %d 个，点阵 %d B，索引 %d B，合计 %.1f KB'
          % (len(cps), len(bmp), len(cps) * 2, (len(bmp) + len(cps) * 2) / 1024))
    with open(os.path.join(HERE, 'trad_font.h'), 'w') as f:
        f.write('// 自动生成，请勿手改：python3 trad_font_gen.py\n')
        f.write('// GB2312（u8g2_font_wqy12_t_gb2312）没有的 Big5 + Big5-HKSCS 汉字，共 %d 个。\n' % len(cps))
        f.write('// 每字 12×12 点阵 24 字节，XBM 行优先（bit0 = 最左），行 11 = 基线行，\n')
        f.write('// 绘制时上沿取 baseline-11，与 wqy12 的汉字同底。\n')
        f.write('#pragma once\n#include <stdint.h>\n\n#define TRAD_CNT %d\n\n' % len(cps))
        f.write('static const uint16_t TRAD_CP[TRAD_CNT] = {\n')
        for i in range(0, len(cps), 12):
            f.write('  ' + ','.join('%d' % c for c in cps[i:i + 12]) + ',\n')
        f.write('};\n\nstatic const uint8_t TRAD_BMP[TRAD_CNT * 24] = {\n')
        for i in range(0, len(bmp), 24):
            f.write('  ' + ','.join('0x%02x' % b for b in bmp[i:i + 24]) + ',\n')
        f.write('};\n')


if __name__ == '__main__':
    main()
