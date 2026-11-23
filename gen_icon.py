# -*- coding: utf-8 -*-
"""生成 SmartXterm 应用图标：深色圆角方块 + 绿色 ">_" 终端符号（与首页 Logo 同款）
纯 stdlib 实现：手写 PNG 编码 + PNG-in-ICO 容器。"""
import zlib, struct, math, os

S = 256          # 最终图标尺寸
SS = 4           # 超采样倍数（抗锯齿）
N = S * SS       # 渲染网格

BG_TOP = (0x24, 0x33, 0x50)   # 顶部深蓝
BG_BOT = (0x0d, 0x15, 0x24)   # 底部更深
ACCENT = (0x4a, 0xde, 0x80)   # 终端绿

def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))

def seg_dist(px, py, ax, ay, bx, by):
    """点到线段距离"""
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    L2 = vx * vx + vy * vy
    if L2 == 0:
        return math.hypot(wx, wy)
    t = max(0.0, min(1.0, (wx * vx + wy * vy) / L2))
    return math.hypot(px - (ax + t * vx), py - (ay + t * vy))

# 圆角方块：边距 16，圆角半径 56
M = 16 * SS
R = 56 * SS
# ">" 折线与 "_" 下划线（逻辑坐标）
SEGS = [
    (64, 70, 126, 128),
    (126, 128, 64, 186),
    (140, 190, 198, 190),
]
HALF = 11 * SS  # 描边半宽（22px 粗）

def subpixel_color(x, y):
    """x,y 为超采样网格坐标，返回 (r,g,b,a)"""
    # 圆角矩形 SDF
    cx = max(M + R, min(x, N - M - R))
    cy = max(M + R, min(y, N - M - R))
    if math.hypot(x - cx, y - cy) > R:
        return (0, 0, 0, 0)
    # 背景垂直渐变
    r, g, b = lerp(BG_TOP, BG_BOT, y / N)
    # 前景符号（任一线段命中即为绿）
    for ax, ay, bx, by in SEGS:
        if seg_dist(x, y, ax * SS, ay * SS, bx * SS, by * SS) <= HALF:
            return (ACCENT[0], ACCENT[1], ACCENT[2], 255)
    return (r, g, b, 255)

rows = []
for Y in range(S):
    row = bytearray()
    for X in range(S):
        r = g = b = a = 0
        for sy in range(SS):
            for sx in range(SS):
                c = subpixel_color(X * SS + sx + 0.5, Y * SS + sy + 0.5)
                r += c[0]; g += c[1]; b += c[2]; a += c[3]
        n = SS * SS
        row += bytes((r // n, g // n, b // n, a // n))
    rows.append(bytes(row))

# ---- PNG 编码（RGBA8） ----
def png_chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

def write_png(w, h, rgba_rows):
    raw = b"".join(b"\x00" + r for r in rgba_rows)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr)
            + png_chunk(b"IDAT", zlib.compress(raw, 9)) + png_chunk(b"IEND", b""))

png256 = write_png(S, S, rows)

# ---- ICO 容器（PNG-in-ICO，Vista+ 支持） ----
ico = (struct.pack("<HHH", 0, 1, 1)
       + struct.pack("<BBBBHHII", S % 256, 0, 0, 0, 1, 32, len(png256), 22)
       + png256)

out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "src-tauri", "icons")
os.makedirs(out_dir, exist_ok=True)
with open(os.path.join(out_dir, "icon.ico"), "wb") as f:
    f.write(ico)
with open(os.path.join(out_dir, "icon.png"), "wb") as f:
    f.write(png256)
print("icon.ico / icon.png 生成完成:", out_dir, len(ico), "bytes")
