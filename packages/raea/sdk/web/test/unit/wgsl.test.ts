// wgsl.ts: a `let` holding a texture or sampler is inlined for Safari; everything else is left as it was
import { expect, test } from "bun:test";
import { inlineHandleLets } from "../../src/wgsl";

const head = `@group(2) @binding(1) var base_color_texture: texture_2d<f32>;
@group(2) @binding(2) var base_color_sampler: sampler;
@group(2) @binding(3) var bindless_textures_2d: binding_array<texture_2d<f32>, 16>;
`;

test("a texture and a sampler held by lets are used directly, in their block only", () => {
  const code = `${head}fn f(uv: vec2<f32>) -> vec4<f32> {
    var c = vec4(1.0);
    if (true) {
        let texture = base_color_texture;
        let sampler_ = base_color_sampler;
        let coords = uv;
        c *= textureSampleBias(texture, sampler_, coords, 0.0);
    }
    let texture_scale = 2.0;
    return c * texture_scale;
}`;
  const out = inlineHandleLets(code);
  expect(out).not.toContain("let texture =");
  expect(out).not.toContain("let sampler_ =");
  expect(out).toContain("textureSampleBias(base_color_texture, base_color_sampler, coords, 0.0)");
  expect(out).toContain("let coords = uv;");
  expect(out).toContain("let texture_scale = 2.0;");
  expect(out).toContain("return c * texture_scale;");
});

test("a binding array's element, over lines, and the same name again in the next block", () => {
  const code = `${head}fn g(i: u32, uv: vec2<f32>) -> f32 {
    var a = 0.0;
    {
        let texture = bindless_textures_2d[
            i
        ];
        a += textureSample(texture, base_color_sampler, uv).r;
    }
    {
        let texture = base_color_texture;
        a += textureSample(texture, base_color_sampler, uv).g;
    }
    return a;
}`;
  const out = inlineHandleLets(code);
  expect(out).toContain("textureSample(bindless_textures_2d[ i ], base_color_sampler, uv).r");
  expect(out).toContain("textureSample(base_color_texture, base_color_sampler, uv).g");
  expect(out).not.toMatch(/let texture\b/);
});

test("a module path (naga_oil's pbr_bindings::) is a binding all the same; a shader with no handles is untouched", () => {
  expect(inlineHandleLets(`${head}fn h() { let t = pbr_bindings::base_color_texture; textureDimensions(t); }`)).toContain("textureDimensions(pbr_bindings::base_color_texture)");
  const plain = "fn k() -> f32 { let x = 1.0; return x; }";
  expect(inlineHandleLets(plain)).toBe(plain);
});
