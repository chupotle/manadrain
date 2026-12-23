#!/usr/bin/env python3
"""
Generate ManaDrain brand icon vector masters and PNG assets for apps/mobile.

Design: Option B — Optical Aperture Vortex (100% mathematically symmetric 6-blade iris).
- True 6-fold cyclic weave: blades 0..5 are drawn sequentially, then blade 0's overlap
  wedge is re-drawn over blade 5 so every blade tucks identically under its neighbor.
- Local-space rotated linear gradient per blade guarantees uniform luminance around 360 deg.
- Optically centered frost-white card (-8 deg subtle dynamism) with amber-gold mythic diamond.

Outputs:
  apps/mobile/assets/brand/manadrain-icon.svg
  apps/mobile/assets/brand/manadrain-adaptive-foreground.svg
  apps/mobile/assets/brand/manadrain-adaptive-monochrome.svg
  apps/mobile/assets/brand/manadrain-splash-icon.svg
  apps/mobile/assets/icon.png                     (1024x1024, opaque #0B1324 gradient, scale=1.22)
  apps/mobile/assets/adaptive-icon.png            (1024x1024, transparent, scale=0.94 inside 66/108 safe zone)
  apps/mobile/assets/adaptive-icon-monochrome.png (1024x1024, transparent pure-white silhouette, scale=0.94)
  apps/mobile/assets/splash-icon.png              (1024x1024, transparent centered emblem, scale=1.08)
  apps/mobile/assets/favicon.png                  (64x64, Lanczos resize of icon.png)

Usage:
  python3 apps/mobile/scripts/generate-brand-icons.py
"""

from __future__ import annotations

import math
import shutil
import subprocess
import tempfile
from pathlib import Path
from PIL import Image

MOBILE_DIR = Path(__file__).resolve().parent.parent
ASSETS_DIR = MOBILE_DIR / "assets"
BRAND_DIR = ASSETS_DIR / "brand"

CHROME_CANDIDATES = (
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
)


def find_chrome() -> str:
    for candidate in CHROME_CANDIDATES:
        resolved = shutil.which(candidate)
        if resolved:
            return resolved
    raise RuntimeError(
        "Headless Chrome/Chromium is required to rasterize SVG brand icons "
        f"(searched: {', '.join(CHROME_CANDIDATES)})."
    )


def blade_path_local(
    r_outer: float = 314.0,
    r_inner: float = 152.0,
    sweep_deg: float = 112.0,
    w_peak: float = 72.0,
    w_end: float = 24.0,
    peak_pos: float = 0.40,
    steps: int = 80,
) -> str:
    """Single canonical aperture-vortex blade centered around (0, 0), starting at angle 0."""
    outer_pts = []
    inner_pts = []
    for i in range(steps + 1):
        t = i / steps
        ang = math.radians(sweep_deg * (t**0.96))
        r_mid = r_outer + (r_inner - r_outer) * (t**0.90)
        if t < peak_pos:
            u = t / peak_pos
            env = math.sin(u * math.pi * 0.5) ** 0.72
        else:
            u = (t - peak_pos) / (1.0 - peak_pos)
            env = math.cos(u * math.pi * 0.5) ** 0.78
        w = w_end * (t**1.15) + w_peak * env
        ro = r_mid + w * 0.50
        ri = max(8.0, r_mid - w * 0.50)
        outer_pts.append((ro * math.cos(ang), ro * math.sin(ang)))
        inner_pts.append((ri * math.cos(ang), ri * math.sin(ang)))

    parts = [f"M {outer_pts[0][0]:.2f} {outer_pts[0][1]:.2f}"]
    for x, y in outer_pts[1:]:
        parts.append(f"L {x:.2f} {y:.2f}")
    for x, y in reversed(inner_pts):
        parts.append(f"L {x:.2f} {y:.2f}")
    parts.append("Z")
    return " ".join(parts)


def blade_highlight_local(
    r_outer: float = 304.0,
    r_inner: float = 166.0,
    sweep_deg: float = 84.0,
    w_peak: float = 14.0,
    steps: int = 56,
) -> str:
    """Subtle crisp inner-edge bevel highlight along each canonical blade."""
    outer_pts = []
    inner_pts = []
    for i in range(steps + 1):
        t = i / steps
        ang = math.radians(10.0 + sweep_deg * (t**0.96))
        r_mid = r_outer + (r_inner - r_outer) * (t**0.90) + 12.0 * math.sin(math.pi * t)
        w = w_peak * (math.sin(math.pi * t) ** 0.85)
        ro = r_mid + w * 0.5
        ri = max(8.0, r_mid - w * 0.5)
        outer_pts.append((ro * math.cos(ang), ro * math.sin(ang)))
        inner_pts.append((ri * math.cos(ang), ri * math.sin(ang)))

    parts = [f"M {outer_pts[0][0]:.2f} {outer_pts[0][1]:.2f}"]
    for x, y in outer_pts[1:]:
        parts.append(f"L {x:.2f} {y:.2f}")
    for x, y in reversed(inner_pts):
        parts.append(f"L {x:.2f} {y:.2f}")
    parts.append("Z")
    return " ".join(parts)


def make_manadrain_svg(
    *,
    transparent_bg: bool = False,
    scale: float = 1.0,
    monochrome: bool = False,
) -> str:
    bp = blade_path_local()
    hp = blade_highlight_local()

    # Exact 6-fold rotational symmetry starting at -15 deg.
    base_offset = -15.0

    if monochrome:
        # High-contrast Android 13+ Material You monochrome mask (pure white artwork, transparent gaps)
        mono_blades = []
        for k in range(6):
            rot = base_offset + k * 60.0
            mono_blades.append(
                f'<g transform="rotate({rot:.1f})">'
                f'<path d="{bp}" fill="#FFFFFF" stroke="#000000" stroke-width="18" stroke-linejoin="round"/>'
                f"</g>"
            )
        # Re-draw blade 0's overlap wedge in the monochrome mask too for exact 6-fold cyclic symmetry
        r_clip = 420.0
        a_start = math.radians(-12.0)
        a_end = math.radians(52.0)
        x1, y1 = r_clip * math.cos(a_start), r_clip * math.sin(a_start)
        x2, y2 = r_clip * math.cos(a_end), r_clip * math.sin(a_end)
        wedge_path = (
            f"M 0 0 L {x1:.2f} {y1:.2f} A {r_clip} {r_clip} 0 0 1 {x2:.2f} {y2:.2f} Z"
        )
        mono_cyclic_cap = (
            f'<g transform="rotate({base_offset:.1f})" clip-path="url(#monoCyclicWedge)">'
            f'<path d="{bp}" fill="#FFFFFF" stroke="#000000" stroke-width="18" stroke-linejoin="round"/>'
            f"</g>"
        )
        return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <clipPath id="monoCyclicWedge">
      <path d="{wedge_path}"/>
    </clipPath>
    <mask id="monoMask">
      <rect width="1024" height="1024" fill="#000000"/>
      <g transform="translate(512, 512) scale({scale:.4f})">
        {''.join(mono_blades)}
        {mono_cyclic_cap}
        <circle cx="0" cy="0" r="158" fill="#000000"/>
        <g transform="rotate(-8)">
          <rect x="-96" y="-134" width="192" height="268" rx="24" fill="#FFFFFF"/>
          <rect x="-66" y="-102" width="132" height="126" rx="12" fill="#000000"/>
          <polygon points="0,-76 32,-39 0,-2 -32,-39" fill="#FFFFFF"/>
          <rect x="-64" y="52" width="128" height="18" rx="9" fill="#000000"/>
          <rect x="-64" y="84" width="84" height="16" rx="8" fill="#000000"/>
        </g>
      </g>
    </mask>
  </defs>
  <rect width="1024" height="1024" fill="#FFFFFF" mask="url(#monoMask)"/>
</svg>
"""

    blade_elems = []
    for k in range(6):
        rot = base_offset + k * 60.0
        blade_elems.append(
            f'<g transform="rotate({rot:.1f})">'
            f'<path d="{bp}" fill="url(#bladeGrad)" stroke="#081020" stroke-width="11" stroke-linejoin="round"/>'
            f'<path d="{hp}" fill="url(#bladeHi)"/>'
            f"</g>"
        )

    # Seamless cyclic closure wedge covering the overlap zone of blade 0 over blade 5
    r_clip = 420.0
    a_start = math.radians(-12.0)
    a_end = math.radians(52.0)
    x1, y1 = r_clip * math.cos(a_start), r_clip * math.sin(a_start)
    x2, y2 = r_clip * math.cos(a_end), r_clip * math.sin(a_end)
    wedge_path = (
        f"M 0 0 L {x1:.2f} {y1:.2f} A {r_clip} {r_clip} 0 0 1 {x2:.2f} {y2:.2f} Z"
    )
    cyclic_cap = (
        f'<g transform="rotate({base_offset:.1f})" clip-path="url(#cyclicWedge)">'
        f'<path d="{bp}" fill="url(#bladeGrad)" stroke="#081020" stroke-width="11" stroke-linejoin="round"/>'
        f'<path d="{hp}" fill="url(#bladeHi)"/>'
        f"</g>"
    )

    bg_rect = (
        "" if transparent_bg else '<rect width="1024" height="1024" fill="url(#bgGrad)"/>'
    )

    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bgGrad" x1="15%" y1="0%" x2="85%" y2="100%">
      <stop offset="0%" stop-color="#13213D"/>
      <stop offset="55%" stop-color="#0B1324"/>
      <stop offset="100%" stop-color="#070C18"/>
    </linearGradient>

    <!-- Local-space blade gradient: outer tip rich cobalt -> mid vivid azure -> inner eye luminous cyan -->
    <linearGradient id="bladeGrad" x1="310" y1="0" x2="-40" y2="210" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1D4ED8"/>
      <stop offset="48%" stop-color="#0EA5E9"/>
      <stop offset="100%" stop-color="#38BDF8"/>
    </linearGradient>

    <linearGradient id="bladeHi" x1="290" y1="30" x2="20" y2="220" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#E0F2FE" stop-opacity="0.0"/>
      <stop offset="45%" stop-color="#E0F2FE" stop-opacity="0.55"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.0"/>
    </linearGradient>

    <clipPath id="cyclicWedge">
      <path d="{wedge_path}"/>
    </clipPath>

    <linearGradient id="cardBody" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="68%" stop-color="#E6F4FE"/>
      <stop offset="100%" stop-color="#C7E7FC"/>
    </linearGradient>

    <linearGradient id="goldEmblem" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FDE047"/>
      <stop offset="52%" stop-color="#F59E0B"/>
      <stop offset="100%" stop-color="#D97706"/>
    </linearGradient>

    <filter id="cardDropShadow" x="-35%" y="-35%" width="170%" height="170%">
      <feDropShadow dx="0" dy="14" stdDeviation="15" flood-color="#020617" flood-opacity="0.82"/>
    </filter>
  </defs>

  {bg_rect}

  <g transform="translate(512, 512) scale({scale:.4f})">
    <!-- 6-fold perfectly symmetric interlocking optical vortex blades -->
    {''.join(blade_elems)}
    {cyclic_cap}

    <!-- Deep centered aperture eye -->
    <circle cx="0" cy="0" r="154" fill="#081020" stroke="#38BDF8" stroke-opacity="0.30" stroke-width="3.5"/>

    <!-- Optically centered crisp tactile card (-8 deg subtle dynamic energy, perfectly balanced) -->
    <g transform="rotate(-8)" filter="url(#cardDropShadow)">
      <rect x="-96" y="-134" width="192" height="268" rx="24" fill="url(#cardBody)"/>
      <!-- Crisp dark obsidian art box -->
      <rect x="-66" y="-102" width="132" height="128" rx="12" fill="#0D162B"/>
      <!-- Faceted amber-gold mythic diamond -->
      <polygon points="0,-76 34,-38 0,0 -34,-38" fill="url(#goldEmblem)"/>
      <polygon points="0,-76 34,-38 0,-38" fill="#FEF08A" fill-opacity="0.48"/>
      <!-- Clean minimal lower card structure bars -->
      <rect x="-64" y="52" width="128" height="18" rx="9" fill="#0F172A" fill-opacity="0.18"/>
      <rect x="-64" y="82" width="84" height="16" rx="8" fill="#0284C7" fill-opacity="0.32"/>
      <!-- Subtle crisp gold rare corner fold -->
      <path d="M 34 -134 L 72 -134 A 24 24 0 0 1 96 -110 L 96 -72 Z" fill="url(#goldEmblem)"/>
    </g>
  </g>
</svg>
"""


def render_svg_to_png(
    chrome_bin: str,
    svg_path: Path,
    png_path: Path,
    size: int = 1024,
    transparent: bool = False,
) -> None:
    svg_text = svg_path.read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory() as tmpdir:
        html_path = Path(tmpdir) / "render.html"
        html = f"""<!doctype html>
<html>
<head>
<style>
  html, body {{ margin: 0; padding: 0; width: {size}px; height: {size}px; overflow: hidden; background: transparent; }}
  svg {{ display: block; width: {size}px; height: {size}px; }}
</style>
</head>
<body>{svg_text}</body>
</html>"""
        html_path.write_text(html, encoding="utf-8")
        cmd = [
            chrome_bin,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--hide-scrollbars",
            f"--window-size={size},{size}",
            f"--screenshot={png_path}",
        ]
        if transparent:
            cmd.append("--default-background-color=00000000")
        cmd.append(html_path.as_uri())
        subprocess.run(
            cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )


def verify_png(
    path: Path,
    expected_size: tuple[int, int],
    expect_transparent_corners: bool,
    max_safe_radius: float | None = None,
) -> None:
    img = Image.open(path)
    assert img.size == expected_size, f"{path.name}: expected {expected_size}, got {img.size}"
    rgba = img.convert("RGBA")
    w, h = rgba.size
    corners = [
        rgba.getpixel((0, 0))[3],
        rgba.getpixel((w - 1, 0))[3],
        rgba.getpixel((0, h - 1))[3],
        rgba.getpixel((w - 1, h - 1))[3],
    ]
    if expect_transparent_corners:
        assert all(a == 0 for a in corners), f"{path.name}: expected transparent corners, got {corners}"
    else:
        assert all(a == 255 for a in corners), f"{path.name}: expected opaque corners, got {corners}"

    alpha = rgba.getchannel("A")
    bbox = alpha.getbbox()
    assert bbox is not None, f"{path.name}: image is completely empty"

    max_r = 0.0
    if max_safe_radius is not None:
        cx, cy = (w - 1) / 2.0, (h - 1) / 2.0
        px = alpha.load()
        for y in range(bbox[1], bbox[3]):
            for x in range(bbox[0], bbox[2]):
                if px[x, y] > 8:
                    r = math.hypot(x - cx, y - cy)
                    if r > max_r:
                        max_r = r
        assert (
            max_r <= max_safe_radius
        ), f"{path.name}: artwork radius {max_r:.1f}px exceeds safe zone {max_safe_radius:.1f}px"

    extra = f", max_radius={max_r:.1f}px" if max_safe_radius is not None else ""
    print(f"Verified {path.relative_to(MOBILE_DIR)}: {img.size} {img.mode}, bbox={bbox}{extra}")


def main() -> None:
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    BRAND_DIR.mkdir(parents=True, exist_ok=True)
    chrome_bin = find_chrome()

    # 1. Full-bleed iOS / Play Store icon (1024x1024, opaque obsidian gradient, scale=1.22)
    icon_svg = BRAND_DIR / "manadrain-icon.svg"
    icon_png = ASSETS_DIR / "icon.png"
    icon_svg.write_text(
        make_manadrain_svg(transparent_bg=False, scale=1.22, monochrome=False),
        encoding="utf-8",
    )
    render_svg_to_png(chrome_bin, icon_svg, icon_png, size=1024, transparent=False)

    # 2. Android Adaptive foreground (1024x1024, transparent, scale=0.94 strictly inside 66/108 safe zone)
    adaptive_svg = BRAND_DIR / "manadrain-adaptive-foreground.svg"
    adaptive_png = ASSETS_DIR / "adaptive-icon.png"
    adaptive_svg.write_text(
        make_manadrain_svg(transparent_bg=True, scale=0.94, monochrome=False),
        encoding="utf-8",
    )
    render_svg_to_png(chrome_bin, adaptive_svg, adaptive_png, size=1024, transparent=True)

    # 3. Android 13+ Material You monochrome silhouette (1024x1024, transparent, scale=0.94)
    mono_svg = BRAND_DIR / "manadrain-adaptive-monochrome.svg"
    mono_png = ASSETS_DIR / "adaptive-icon-monochrome.png"
    mono_svg.write_text(
        make_manadrain_svg(transparent_bg=True, scale=0.94, monochrome=True),
        encoding="utf-8",
    )
    render_svg_to_png(chrome_bin, mono_svg, mono_png, size=1024, transparent=True)

    # 4. Native splash screen & in-app brand emblem (1024x1024, transparent, scale=1.08)
    splash_svg = BRAND_DIR / "manadrain-splash-icon.svg"
    splash_png = ASSETS_DIR / "splash-icon.png"
    splash_svg.write_text(
        make_manadrain_svg(transparent_bg=True, scale=1.08, monochrome=False),
        encoding="utf-8",
    )
    render_svg_to_png(chrome_bin, splash_svg, splash_png, size=1024, transparent=True)

    # 5. Web favicon (64x64, crisp Lanczos resize from icon.png)
    favicon_png = ASSETS_DIR / "favicon.png"
    with Image.open(icon_png) as src:
        favicon = src.convert("RGBA").resize((64, 64), Image.Resampling.LANCZOS)
        favicon.save(favicon_png, format="PNG", optimize=True)

    # Validate all generated PNGs (66/108 safe-zone radius on 1024px canvas = 312.89px)
    android_safe_radius = (66.0 / 108.0) * 512.0
    verify_png(icon_png, (1024, 1024), expect_transparent_corners=False)
    verify_png(
        adaptive_png,
        (1024, 1024),
        expect_transparent_corners=True,
        max_safe_radius=android_safe_radius,
    )
    verify_png(
        mono_png,
        (1024, 1024),
        expect_transparent_corners=True,
        max_safe_radius=android_safe_radius,
    )
    verify_png(splash_png, (1024, 1024), expect_transparent_corners=True)
    verify_png(favicon_png, (64, 64), expect_transparent_corners=False)


if __name__ == "__main__":
    main()
