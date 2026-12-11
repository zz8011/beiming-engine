# -*- coding: utf-8 -*-
# SPDX-License-Identifier: MIT
# SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
"""北冥引擎 · Blender 外部贴图与 HDRI 解码前纯 Python 容器预检（零 bpy 依赖）。

在将任何外部 PNG / JPEG / OpenEXR 交给 Blender 或 OpenImageIO 解码前，仅用 Python 标准库核验：
1. 魔数嗅探（绝不信任文件扩展名）与字节/像素硬上限（128 MiB / 32M px / 16384 边长）。
2. PNG：IHDR 首块、全块 CRC32、块数量上限 4096、拒收动画或未声明 HDR 块（acTL/cICP/mDCV/cLLI）、要求 IDAT 与 IEND。
3. JPEG：段数上限 4096、扫描数上限 64、SOF 尺寸、EXIF 方向读取、强制检查 EOI 防 libjpeg 静默填灰块。
4. OpenEXR：仅接受单部件非 deep 非 tiled 扫描线 EXR，校验 dataWindow 与扫描线偏移表单调有序且不越界。
"""
from __future__ import annotations

import os
import stat
import struct
import zlib
from typing import Any

MAX_BYTES = 128 * 1024 * 1024
MAX_PIXELS = 32_000_000
MAX_DIM = 16384
MAX_PNG_CHUNKS = 4096
MAX_JPEG_SEGMENTS = 4096
MAX_JPEG_SCANS = 64

__all__ = [
    'ImagePreflightError',
    'MAX_BYTES',
    'MAX_DIM',
    'MAX_JPEG_SCANS',
    'MAX_JPEG_SEGMENTS',
    'MAX_PIXELS',
    'MAX_PNG_CHUNKS',
    'preflight_image_bytes',
    'preflight_image_file',
]

_PNG_MAGIC = b'\x89PNG\r\n\x1a\n'
_JPEG_MAGIC = b'\xff\xd8'
_EXR_MAGIC = b'\x76\x2f\x31\x01'
_FORBIDDEN_PNG_CHUNKS = frozenset({b'acTL', b'cICP', b'mDCV', b'cLLI'})
# EXR compression id -> scanlines per chunk (OpenEXR spec)
_EXR_LINES_PER_BLOCK = {0: 1, 1: 1, 2: 1, 3: 16, 4: 32, 5: 16, 6: 32, 7: 32, 8: 32, 9: 256}
_JPEG_SOF_MARKERS = frozenset({0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf})


class ImagePreflightError(ValueError):
    """容器魔数、尺寸、校验和或结构不合法（Fail-Closed 拒解码）。"""


def _check_dims(width: int, height: int, max_pixels: int = MAX_PIXELS, max_dim: int = MAX_DIM) -> None:
    if width <= 0 or height <= 0:
        raise ImagePreflightError(f'图像尺寸必须为正整数（收到 {width}x{height}）')
    if width > max_dim or height > max_dim:
        raise ImagePreflightError(f'图像边长 {width}x{height} 超过上限 {max_dim}')
    if width * height > max_pixels:
        raise ImagePreflightError(f'图像像素总数 {width * height} 超过上限 {max_pixels}')


def _preflight_png(data: bytes, max_pixels: int, max_dim: int) -> dict[str, Any]:
    pos = len(_PNG_MAGIC)
    total = len(data)
    chunks = 0
    width = 0
    height = 0
    bit_depth = 0
    color_type = 0
    saw_ihdr = False
    saw_idat = False
    saw_iend = False

    while pos < total:
        chunks += 1
        if chunks > MAX_PNG_CHUNKS:
            raise ImagePreflightError(f'PNG 块数超过上限 {MAX_PNG_CHUNKS}')
        if pos + 12 > total:
            raise ImagePreflightError('PNG 块头截断')
        length = struct.unpack('>I', data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        body_start = pos + 8
        body_end = body_start + length
        crc_end = body_end + 4
        if crc_end > total:
            raise ImagePreflightError(f'PNG 块 {ctype!r} 载荷截断')
        expected_crc = struct.unpack('>I', data[body_end:crc_end])[0]
        actual_crc = zlib.crc32(data[pos + 4:body_end]) & 0xffffffff
        if actual_crc != expected_crc:
            raise ImagePreflightError(f'PNG 块 {ctype.decode("latin1")} CRC32 校验失败')

        if chunks == 1:
            if ctype != b'IHDR' or length != 13:
                raise ImagePreflightError('PNG 首块必须是 13 字节 IHDR')
            width, height, bit_depth, color_type = struct.unpack('>IIBB', data[body_start:body_start + 10])
            _check_dims(width, height, max_pixels, max_dim)
            saw_ihdr = True
        elif ctype in _FORBIDDEN_PNG_CHUNKS:
            raise ImagePreflightError(f'PNG 含不允许的块 {ctype.decode("ascii")}')
        elif ctype == b'IDAT':
            saw_idat = True
        elif ctype == b'IEND':
            if length != 0:
                raise ImagePreflightError('PNG IEND 块长度必须为 0')
            saw_iend = True
            pos = crc_end
            break
        pos = crc_end

    if not (saw_ihdr and saw_idat and saw_iend):
        raise ImagePreflightError('PNG 缺少必需的 IHDR / IDAT / IEND 块')
    if pos != total:
        raise ImagePreflightError('PNG IEND 之后存在尾随冗余字节')
    return {
        'format': 'png', 'width': width, 'height': height,
        'bit_depth': bit_depth, 'color_type': color_type, 'chunks': chunks, 'bytes': total,
    }


def _parse_exif_orientation(payload: bytes) -> int:
    if not payload.startswith(b'Exif\x00\x00') or len(payload) < 14:
        return 1
    tiff = payload[6:]
    endian = '<' if tiff[:2] == b'II' else ('>' if tiff[:2] == b'MM' else None)
    if endian is None or struct.unpack(endian + 'H', tiff[2:4])[0] != 42:
        return 1
    ifd_off = struct.unpack(endian + 'I', tiff[4:8])[0]
    if ifd_off + 2 > len(tiff):
        return 1
    count = struct.unpack(endian + 'H', tiff[ifd_off:ifd_off + 2])[0]
    pos = ifd_off + 2
    for _ in range(min(count, 256)):
        if pos + 12 > len(tiff):
            break
        tag, typ, cnt = struct.unpack(endian + 'HHI', tiff[pos:pos + 8])
        if tag == 0x0112 and typ == 3 and cnt == 1:
            val = struct.unpack(endian + 'H', tiff[pos + 8:pos + 10])[0]
            return val if 1 <= val <= 8 else 1
        pos += 12
    return 1


def _preflight_jpeg(data: bytes, max_pixels: int, max_dim: int) -> dict[str, Any]:
    total = len(data)
    pos = 2
    segments = 0
    scans = 0
    width = 0
    height = 0
    orientation = 1
    saw_eoi = False

    while pos < total:
        if data[pos] != 0xff:
            raise ImagePreflightError(f'JPEG 偏移 {pos} 缺少段标记 0xFF')
        while pos < total and data[pos] == 0xff:
            pos += 1
        if pos >= total:
            raise ImagePreflightError('JPEG 在标记处截断')
        marker = data[pos]
        pos += 1
        segments += 1
        if segments > MAX_JPEG_SEGMENTS:
            raise ImagePreflightError(f'JPEG 段数超过上限 {MAX_JPEG_SEGMENTS}')
        if marker == 0xd9:
            saw_eoi = True
            break
        if marker == 0x01 or 0xd0 <= marker <= 0xd7:
            continue
        if pos + 2 > total:
            raise ImagePreflightError('JPEG 段长度字段截断')
        seg_len = struct.unpack('>H', data[pos:pos + 2])[0]
        if seg_len < 2 or pos + seg_len > total:
            raise ImagePreflightError(f'JPEG 段 0xFF{marker:02X} 长度越界或截断')
        seg_body = data[pos + 2:pos + seg_len]
        pos += seg_len

        if marker == 0xe1 and seg_body.startswith(b'Exif\x00\x00'):
            orientation = _parse_exif_orientation(seg_body)
        elif marker in _JPEG_SOF_MARKERS:
            if len(seg_body) < 5:
                raise ImagePreflightError('JPEG SOF 段过短')
            height, width = struct.unpack('>HH', seg_body[1:5])
            _check_dims(width, height, max_pixels, max_dim)
        elif marker == 0xda:
            scans += 1
            if scans > MAX_JPEG_SCANS:
                raise ImagePreflightError(f'JPEG 扫描数超过上限 {MAX_JPEG_SCANS}')
            # 跳过熵编码流直到下一个非填充/非 RST 标记
            while pos < total:
                idx = data.find(b'\xff', pos)
                if idx < 0 or idx + 1 >= total:
                    raise ImagePreflightError('JPEG 熵编码数据截断，缺少 EOI 结束标记')
                nxt = data[idx + 1]
                if nxt == 0x00 or (0xd0 <= nxt <= 0xd7):
                    pos = idx + 2
                elif nxt == 0xff:
                    pos = idx + 1
                else:
                    pos = idx
                    break

    if not saw_eoi:
        raise ImagePreflightError('JPEG 文件截断，缺少 EOI（0xFFD9）结束标记')
    if not scans:
        raise ImagePreflightError('JPEG 缺少 SOS 扫描段')
    if width <= 0 or height <= 0:
        raise ImagePreflightError('JPEG 缺少合法的 SOF 尺寸帧头')
    return {
        'format': 'jpeg', 'width': width, 'height': height,
        'orientation': orientation, 'segments': segments, 'scans': scans, 'bytes': total,
    }


def _preflight_exr(data: bytes, max_pixels: int, max_dim: int) -> dict[str, Any]:
    total = len(data)
    if total < 16:
        raise ImagePreflightError('OpenEXR 文件过短')
    ver_flags = struct.unpack('<I', data[4:8])[0]
    version = ver_flags & 0xff
    if version != 2:
        raise ImagePreflightError(f'不支持的 OpenEXR 版本 {version}')
    if ver_flags & 0x200:
        raise ImagePreflightError('OpenEXR 仅接受单部件扫描线图，拒绝 tiled 格式')
    if ver_flags & 0x800:
        raise ImagePreflightError('OpenEXR 仅接受单部件扫描线图，拒绝 deep 格式')
    if ver_flags & 0x1000:
        raise ImagePreflightError('OpenEXR 仅接受单部件扫描线图，拒绝 multipart 格式')

    pos = 8
    attrs: dict[str, tuple[str, bytes]] = {}
    attr_count = 0
    while pos < total:
        if data[pos] == 0:
            pos += 1
            break
        attr_count += 1
        if attr_count > 1024:
            raise ImagePreflightError('OpenEXR 头部属性数超过上限')
        name_end = data.find(b'\x00', pos)
        if name_end < 0:
            raise ImagePreflightError('OpenEXR 属性名截断')
        name = data[pos:name_end].decode('ascii', errors='replace')
        type_end = data.find(b'\x00', name_end + 1)
        if type_end < 0 or type_end + 5 > total:
            raise ImagePreflightError(f'OpenEXR 属性 {name!r} 类型或长度截断')
        typ = data[name_end + 1:type_end].decode('ascii', errors='replace')
        size = struct.unpack('<I', data[type_end + 1:type_end + 5])[0]
        val_start = type_end + 5
        val_end = val_start + size
        if val_end > total:
            raise ImagePreflightError(f'OpenEXR 属性 {name!r} 载荷越界')
        attrs[name] = (typ, data[val_start:val_end])
        pos = val_end
    else:
        raise ImagePreflightError('OpenEXR 头部未以空字节终止')

    if 'dataWindow' not in attrs or 'channels' not in attrs or 'compression' not in attrs:
        raise ImagePreflightError('OpenEXR 缺少必需头部属性（dataWindow / channels / compression）')
    _, dw_bytes = attrs['dataWindow']
    if len(dw_bytes) != 16:
        raise ImagePreflightError('OpenEXR dataWindow 字节长度非法')
    x_min, y_min, x_max, y_max = struct.unpack('<iiii', dw_bytes)
    width = x_max - x_min + 1
    height = y_max - y_min + 1
    _check_dims(width, height, max_pixels, max_dim)

    _, comp_bytes = attrs['compression']
    if len(comp_bytes) != 1 or comp_bytes[0] not in _EXR_LINES_PER_BLOCK:
        raise ImagePreflightError('OpenEXR 压缩编码标识非法')
    lines_per_block = _EXR_LINES_PER_BLOCK[comp_bytes[0]]
    block_count = (height + lines_per_block - 1) // lines_per_block
    table_end = pos + block_count * 8
    if table_end > total:
        raise ImagePreflightError('OpenEXR 扫描线偏移表截断')

    previous_end = table_end
    for i in range(block_count):
        off = struct.unpack('<Q', data[pos + i * 8:pos + (i + 1) * 8])[0]
        if off < previous_end or off + 8 > total:
            raise ImagePreflightError(f'OpenEXR 扫描线偏移表第 {i} 项乱序或越界（offset={off}）')
        payload_size = struct.unpack_from('<i', data, off + 4)[0]
        previous_end = off + 8 + payload_size
        if payload_size < 0 or previous_end > total:
            raise ImagePreflightError(f'OpenEXR 扫描线块第 {i} 项像素载荷长度非法或截断')

    return {
        'format': 'exr', 'width': width, 'height': height,
        'compression': comp_bytes[0], 'scanline_blocks': block_count, 'bytes': total,
    }


def preflight_image_bytes(
    data: bytes,
    *,
    max_bytes: int = MAX_BYTES,
    max_pixels: int = MAX_PIXELS,
    max_dim: int = MAX_DIM,
) -> dict[str, Any]:
    """按魔数嗅探并校验 PNG / JPEG / OpenEXR 字节流，合法返回元数据，非法抛 ImagePreflightError。"""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise ImagePreflightError('预检输入必须是字节流')
    raw = bytes(data)
    if not raw:
        raise ImagePreflightError('图像文件为空')
    if len(raw) > max_bytes:
        raise ImagePreflightError(f'图像字节数 {len(raw)} 超过上限 {max_bytes}')
    if raw.startswith(_PNG_MAGIC):
        return _preflight_png(raw, max_pixels, max_dim)
    if raw.startswith(_JPEG_MAGIC):
        return _preflight_jpeg(raw, max_pixels, max_dim)
    if raw.startswith(_EXR_MAGIC):
        return _preflight_exr(raw, max_pixels, max_dim)
    raise ImagePreflightError('无法识别的图像容器魔数（仅接受 PNG / JPEG / 单部件扫描线 OpenEXR）')


def preflight_image_file(
    file_path: str | os.PathLike[str],
    *,
    max_bytes: int = MAX_BYTES,
    max_pixels: int = MAX_PIXELS,
    max_dim: int = MAX_DIM,
) -> dict[str, Any]:
    """读取并预检磁盘上的外部图像文件（先核大小上限再读入内存）。

    全程只用一个 fd：以 O_NONBLOCK 打开（管道 / 设备不会卡在 open），末级符号链接一律拒收（显式 lstat 判定，
    支持的平台再叠加 O_NOFOLLOW 原子兜底），随后对同一个 fd 做 fstat，只接受普通文件。
    """
    path_str = os.fspath(file_path)
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
    try:
        if stat.S_ISLNK(os.lstat(path_str).st_mode):
            raise ImagePreflightError(f'图像文件不能是符号链接：{os.path.basename(path_str)}')
        fd = os.open(path_str, flags)
    except OSError as exc:
        raise ImagePreflightError(f'无法打开图像文件：{os.path.basename(path_str)}') from exc
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ImagePreflightError('图像必须为普通文件')
        if info.st_size > max_bytes:
            raise ImagePreflightError(f'图像文件字节数 {info.st_size} 超过上限 {max_bytes}')
        with os.fdopen(fd, 'rb', closefd=False) as fh:
            raw = fh.read(info.st_size + 1)
        if len(raw) != info.st_size:
            raise ImagePreflightError('图像文件读取期间大小发生变化')
    finally:
        os.close(fd)
    return preflight_image_bytes(raw, max_bytes=max_bytes, max_pixels=max_pixels, max_dim=max_dim)
