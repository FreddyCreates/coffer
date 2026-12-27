#!/usr/bin/env python3
"""Render the 1200x630 share card for coffer.pocketnova.app (PIL, house palette)."""
from PIL import Image, ImageDraw, ImageFont

W, H = 1200, 630
INK = (7, 9, 12)
PANEL = (13, 17, 23)
PAPER = (236, 231, 219)
DIM = (154, 163, 173)
AMBER = (232, 179, 75)

img = Image.new("RGB", (W, H), INK)
d = ImageDraw.Draw(img)
# accent rule + panel frame
d.rectangle([0, 0, W, 6], fill=AMBER)
d.rounded_rectangle([48, 48, W - 48, H - 48], radius=24, outline=(30, 38, 50), width=2, fill=PANEL)

def font(path, size):
    return ImageFont.truetype(path, size)

SANS_B = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"

d.text((96, 110), "COFFER  ·  A MEDINATECH LABS BUSINESS", font=font(MONO, 25), fill=AMBER)
d.text((96, 168), "Coffer", font=font(SANS_B, 120), fill=PAPER)
d.text((96, 306), "The wallets & vaults API.", font=font(SANS, 54), fill=DIM)
d.text((96, 428), "Production Solana wallets by type — operational, token, agent.", font=font(SANS, 31), fill=DIM)
d.text((96, 472), "Encrypted vaults. Owners hold the keys. The API never signs.", font=font(SANS, 31), fill=DIM)
d.text((96, 540), "coffer.pocketnova.app", font=font(MONO, 27), fill=AMBER)
img.save("src/og.png", "PNG", optimize=True)
print("wrote src/og.png", img.size)
