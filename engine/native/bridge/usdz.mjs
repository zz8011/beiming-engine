// 北冥引擎 · 资产桥：把三角网格、材质和内嵌 PNG 写成确定性的 USDZ。
//   crc32(bytes)：输入 Uint8Array，返回无符号 32 位校验和。
//   packUsdz(entries)：按 { name, data } 数组的顺序存储文件，返回数据按 64 字节对齐的 Buffer。
//   buildUsda(mesh, { normals, name, material, textures })：由顶点、三角面、可选 UV 和贴图名生成 USD 文本。
//   exportUsdz({ mesh, normals, textures, material }, { name })：将 USD 层及提供的贴图字节打包为 Buffer。
// 贴图坐标的 v 朝上（v 最大对应图片最上面一行），和烘焙贴图一致；USD 也是这个方向，所以原样写出、不翻转。
const slots = ['normal', 'orm', 'albedo'];
const shaderNames = { normal: 'NormalTex', orm: 'OrmTex', albedo: 'AlbedoTex' };
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

export function crc32(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('字节要是 Uint8Array');
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return ~crc >>> 0;
}

export function packUsdz(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 65535) throw new RangeError('文件项数不合法');
  const names = new Set(), files = [];
  let off = 0, directorySize = 0;
  for (const entry of entries) {
    const { name, data } = entry ?? {};
    if (typeof name !== 'string' || name.length > 255 || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(name) ||
        name.split('/').some(s => s === '.' || s === '..') || names.has(name)) throw new RangeError('文件名不合法或重复');
    if (!files.length && !/\.usd[ac]?$/.test(name)) throw new RangeError('首项必须是 USD 层');
    if (!(data instanceof Uint8Array)) throw new TypeError('文件数据要是 Uint8Array');
    names.add(name);
    const gap = (64 - (off + 30 + name.length) % 64) % 64;
    const extra = gap > 0 && gap < 4 ? gap + 64 : gap;
    files.push({ name, data, off, extra });
    off += 30 + name.length + extra + data.length;
    directorySize += 46 + name.length;
    if (off + directorySize + 22 > 0xffffffff) throw new RangeError('总长度超过 ZIP 的 32 位上限');
  }

  const out = Buffer.alloc(off + directorySize + 22);
  let central = off;
  for (const { name, data, off: local, extra } of files) {
    const crc = crc32(data), size = data.length;
    out.writeUInt32LE(0x04034b50, local);
    out.writeUInt16LE(20, local + 4);
    out.writeUInt16LE(0x0021, local + 12);
    out.writeUInt32LE(crc, local + 14);
    out.writeUInt32LE(size, local + 18);
    out.writeUInt32LE(size, local + 22);
    out.writeUInt16LE(name.length, local + 26);
    out.writeUInt16LE(extra, local + 28);
    const afterName = local + 30 + name.length;
    out.write(name, local + 30, 'ascii');
    if (extra) {
      out.writeUInt16LE(0x1986, afterName);
      out.writeUInt16LE(extra - 4, afterName + 2);
    }
    out.set(data, afterName + extra);

    out.writeUInt32LE(0x02014b50, central);
    out.writeUInt16LE(20, central + 4);
    out.writeUInt16LE(20, central + 6);
    out.writeUInt16LE(0x0021, central + 14);
    out.writeUInt32LE(crc, central + 16);
    out.writeUInt32LE(size, central + 20);
    out.writeUInt32LE(size, central + 24);
    out.writeUInt16LE(name.length, central + 28);
    out.writeUInt32LE(local, central + 42);
    out.write(name, central + 46, 'ascii');
    central += 46 + name.length;
  }
  out.writeUInt32LE(0x06054b50, central);
  out.writeUInt16LE(files.length, central + 8);
  out.writeUInt16LE(files.length, central + 10);
  out.writeUInt32LE(directorySize, central + 12);
  out.writeUInt32LE(off, central + 16);
  return out;
}

function checkArray(values, label, length) {
  if (!(Array.isArray(values) || ArrayBuffer.isView(values)) || !Number.isInteger(values.length) ||
      (length !== undefined && values.length !== length)) throw new RangeError(label + '长度不合法');
  for (const x of values) if (!Number.isFinite(x)) throw new RangeError(label + '含有非有限数');
}

function tuples(values, width) {
  const result = [];
  for (let i = 0; i < values.length; i += width) {
    result.push('(' + values.slice(i, i + width).join(', ') + ')');
  }
  return '[' + result.join(', ') + ']';
}

export function buildUsda(mesh, { normals = null, name = 'Asset', material = {}, textures = [] } = {}) {
  const { verts, tris, uvs } = mesh ?? {};
  checkArray(verts, '顶点');
  if (!verts.length || verts.length % 3) throw new RangeError('顶点长度不合法');
  checkArray(tris, '三角面');
  if (!tris.length || tris.length % 3) throw new RangeError('三角面长度不合法');
  const n = verts.length / 3, lo = Array(3).fill(Infinity), hi = Array(3).fill(-Infinity);
  for (const index of tris) {
    if (!Number.isInteger(index) || index < 0 || index >= n) throw new RangeError('三角面顶点号越界或不是整数');
    for (let k = 0; k < 3; k++) {
      const x = verts[index * 3 + k];
      lo[k] = Math.min(lo[k], x);
      hi[k] = Math.max(hi[k], x);
    }
  }
  if (uvs != null) checkArray(uvs, '贴图坐标', n * 2);
  if (normals != null) checkArray(normals, '法线', n * 3);
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new RangeError('场景名不合法');
  if (!Array.isArray(textures) || textures.some(t => !slots.includes(t)) ||
      new Set(textures).size !== textures.length) throw new RangeError('贴图种类不合法');
  if (textures.length && uvs == null) throw new RangeError('使用贴图需要贴图坐标');
  const { color = [1, 1, 1], roughness = 0.8, metalness = 0 } = material;
  checkArray(color, '材质颜色', 3);
  if (!Number.isFinite(roughness) || !Number.isFinite(metalness)) throw new RangeError('材质参数不是有限数');

  const surface = '/' + name + '/Materials/Surface';
  const lines = ['#usda 1.0', '(', `    defaultPrim = "${name}"`, '    metersPerUnit = 1', '    upAxis = "Y"', ')', '',
    `def Xform "${name}" (`, '    kind = "component"', ')', '{', '    def Mesh "Mesh" (',
    '        prepend apiSchemas = ["MaterialBindingAPI"]', '    )', '    {', '        uniform token subdivisionScheme = "none"',
    `        float3[] extent = ${tuples([...lo, ...hi], 3)}`,
    `        int[] faceVertexCounts = [${Array(tris.length / 3).fill(3).join(', ')}]`,
    `        int[] faceVertexIndices = [${tris.join(', ')}]`, `        point3f[] points = ${tuples(verts, 3)}`];
  if (normals) lines.push(`        normal3f[] normals = ${tuples(normals, 3)} (`, '            interpolation = "vertex"', '        )');
  if (uvs) lines.push(`        texCoord2f[] primvars:st = ${tuples(uvs, 2)} (`, '            interpolation = "vertex"', '        )');
  lines.push(`        rel material:binding = <${surface}>`, '    }', '', '    def Scope "Materials"', '    {',
    '        def Material "Surface"', '        {', `            token outputs:surface.connect = <${surface}/Preview.outputs:surface>`,
    '            def Shader "Preview"', '            {', '                uniform token info:id = "UsdPreviewSurface"');
  const field = text => lines.push('                ' + text);
  if (textures.includes('albedo')) field(`color3f inputs:diffuseColor.connect = <${surface}/AlbedoTex.outputs:rgb>`);
  else field(`color3f inputs:diffuseColor = (${color.join(', ')})`);
  if (textures.includes('orm')) {
    field(`float inputs:metallic.connect = <${surface}/OrmTex.outputs:b>`);
    field(`float inputs:roughness.connect = <${surface}/OrmTex.outputs:g>`);
    field(`float inputs:occlusion.connect = <${surface}/OrmTex.outputs:r>`);
  } else {
    field(`float inputs:metallic = ${metalness}`);
    field(`float inputs:roughness = ${roughness}`);
  }
  if (textures.includes('normal')) field(`normal3f inputs:normal.connect = <${surface}/NormalTex.outputs:rgb>`);
  field('token outputs:surface');
  lines.push('            }');
  if (textures.length) {
    lines.push('            def Shader "Reader"', '            {');
    field('uniform token info:id = "UsdPrimvarReader_float2"');
    field('string inputs:varname = "st"');
    field('float2 outputs:result');
    lines.push('            }');
  }
  for (const slot of slots) {
    if (!textures.includes(slot)) continue;
    lines.push(`            def Shader "${shaderNames[slot]}"`, '            {');
    field('uniform token info:id = "UsdUVTexture"');
    field(`asset inputs:file = @textures/${slot}.png@`);
    field(`float2 inputs:st.connect = <${surface}/Reader.outputs:result>`);
    field(`token inputs:sourceColorSpace = "${slot === 'albedo' ? 'sRGB' : 'raw'}"`);
    field('token inputs:wrapS = "clamp"');
    field('token inputs:wrapT = "clamp"');
    if (slot === 'normal') {
      field('float4 inputs:scale = (2, 2, 2, 1)');
      field('float4 inputs:bias = (-1, -1, -1, 0)');
    }
    if (slot === 'orm') for (const channel of ['r', 'g', 'b']) field('float outputs:' + channel);
    else field('float3 outputs:rgb');
    lines.push('            }');
  }
  lines.push('        }', '    }', '}', '');
  return lines.join('\n');
}

export function exportUsdz({ mesh, normals = null, textures = {}, material = {} }, { name = 'Asset' } = {}) {
  for (const key of Object.keys(textures)) if (!slots.includes(key)) throw new RangeError('贴图种类不合法');
  const active = slots.filter(slot => textures[slot] != null);
  const entries = active.map(slot => {
    const data = textures[slot];
    if (!(data instanceof Uint8Array)) throw new TypeError('贴图要是 Uint8Array');
    if (!pngSignature.every((byte, i) => data[i] === byte)) throw new RangeError('贴图缺少 PNG 签名');
    return { name: 'textures/' + slot + '.png', data };
  });
  const layer = buildUsda(mesh, { normals, name, material, textures: active });
  return packUsdz([{ name: 'asset.usda', data: Buffer.from(layer) }, ...entries]);
}
