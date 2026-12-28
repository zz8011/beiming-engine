// 北冥引擎 · 作品描述原始文本与 JSON 唯一读取口（仅 Node 标准库，0 外部依赖）。各入口在此基础上校验自己的字段。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

// 去掉只给人看的字段（镜头说明、文档位置、流程标记）：改了它们，画面一帧不变，画面缓存和 D 路线的场景包都按这份算
export function filmForPicture({ docs, flow, ...film }) {
  return Array.isArray(film.shots) ? { ...film, shots: film.shots.map(({ purpose, ...shot }) => shot) } : film;
}

export function parseFilmDocument(text, { stripBom = false } = {}) {
  if (stripBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { value: JSON.parse(text), text };
}

export function readFilmDocument(file, { stripBom = false } = {}) {
  return parseFilmDocument(readFileSync(file, 'utf8'), { stripBom });
}

export async function readFilmDocumentAsync(file, { stripBom = false } = {}) {
  return parseFilmDocument(await readFile(file, 'utf8'), { stripBom });
}

export function tryParseFilmDocument(text, { stripBom = false } = {}) {
  try {
    return parseFilmDocument(text, { stripBom });
  } catch {
    return null;
  }
}

export function tryReadFilmDocument(file, { stripBom = false } = {}) {
  try {
    return readFilmDocument(file, { stripBom });
  } catch {
    return null;
  }
}

export async function tryReadFilmDocumentAsync(file, { stripBom = false } = {}) {
  try {
    return await readFilmDocumentAsync(file, { stripBom });
  } catch {
    return null;
  }
}
