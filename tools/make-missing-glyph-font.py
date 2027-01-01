"""Builds the font embedded in js/missing-glyph.js and prints it as base64.

    pip install fonttools brotli
    python3 tools/make-missing-glyph-font.py

Every character is the same blank glyph, 1em wide. The rest makes browsers use
it in the cases where they would otherwise pick a system font or drop a width:
  - cmap format 14: emoji followed by U+FE0F, joined emoji, and in Firefox
    also flags and skin tones;
  - ccmp: invisible characters (the joiners inside emoji) get a width too,
    because the canvas draws a placeholder for each of them;
  - GDEF + kern: combining marks keep their width.
"""
import base64
import io
import struct

from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib.tables._c_m_a_p import CmapSubtable
from fontTools.ttLib.tables._g_l_y_f import Glyph

GLYPHS = ['.notdef', 'any', 'wide', 'selector']

# Characters that can be followed by U+FE0F.
EMOJI_BASES = [(0x23, 0x23), (0x2A, 0x2A), (0x30, 0x39), (0xA9, 0xA9),
               (0xAE, 0xAE), (0x2000, 0x33FF), (0x1F000, 0x1FAFF)]

# first, last, glyph. Variation selectors stay out of ccmp, so they have no width.
CHARACTERS = [(0x20, 0xFDFF, 1), (0xFE00, 0xFE0F, 3), (0xFE10, 0xE00FF, 1),
              (0xE0100, 0xE01EF, 3), (0xE01F0, 0x10FFFF, 1)]


def uint24(n):
    return struct.pack('>L', n)[1:]


def raw_cmap(fmt, platform, encoding, data):
    """A cmap subtable from ready bytes: fontTools can't write these compactly."""
    table = CmapSubtable.newSubtable(fmt)
    table.platformID, table.platEncID, table.language = platform, encoding, 0
    table.cmap, table.uvsDict = {}, {}
    table.compile = lambda font: data
    return table


def all_characters():
    data = struct.pack('>HHLLL', 13, 0, 16 + 12 * len(CHARACTERS), 0, len(CHARACTERS))
    return data + b''.join(struct.pack('>LLL', *group) for group in CHARACTERS)


def emoji_sequences():
    ranges = []  # start, how many more: at most 255
    for first, last in EMOJI_BASES:
        while first <= last:
            more = min(255, last - first)
            ranges.append(uint24(first) + bytes([more]))
            first += more + 1
    body = struct.pack('>L', len(ranges)) + b''.join(ranges)
    return (struct.pack('>HLL', 14, 21 + len(body), 1)
            + uint24(0xFE0F) + struct.pack('>LL', 21, 0) + body)


fb = FontBuilder(1000, isTTF=True)
fb.setupGlyphOrder(GLYPHS)
fb.setupCharacterMap({})
# Browsers reject a font without a single outline, so .notdef, never shown, has one.
pen = TTGlyphPen(None)
pen.moveTo((0, 0))
pen.lineTo((0, 10))
pen.lineTo((10, 0))
pen.closePath()
fb.setupGlyf({name: pen.glyph() if name == '.notdef' else Glyph() for name in GLYPHS})
fb.setupHorizontalMetrics({name: (1000, 0) for name in GLYPHS})
fb.setupHorizontalHeader(ascent=800, descent=-200)
fb.setupNameTable({'familyName': 'Woodpile Missing Glyph', 'styleName': 'Regular'})
fb.setupOS2(sTypoAscender=800, usWinAscent=800, usWinDescent=200)
fb.setupPost(keepGlyphNames=False)
font = fb.font
addOpenTypeFeaturesFromString(font, '''
    languagesystem DFLT dflt;
    feature ccmp { sub any by wide; } ccmp;
    feature kern { pos wide 0; } kern;
    table GDEF { GlyphClassDef [any wide],,,; } GDEF;
''')
font['cmap'].tables = [raw_cmap(14, 0, 5, emoji_sequences()),
                       raw_cmap(13, 3, 10, all_characters())]
font.recalcTimestamp = False  # the same bytes on every run
font['head'].created = font['head'].modified = 3849984000
font.flavor = 'woff2'
out = io.BytesIO()
font.save(out)
print(base64.b64encode(out.getvalue()).decode())
