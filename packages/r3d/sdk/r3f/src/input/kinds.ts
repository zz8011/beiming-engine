// Every three.js class an R3F scene can hold that puts something on screen (every Object3D and Material in three's
// core), and what beiming-r3d draws for it: the coverage of R3F as beiming-r3d's input. test/coverage.test.ts walks three's exports
// and fails on one missing here, so a class added to three (or one the version beiming-r3d is tested on gains) is decided
// here. Statuses as the three host's (../three/kinds.ts): drawn, near (note says what differs), setting, engine; and
//   none       nothing to draw (a bone, an audio source, a camera that isn't the one drawn with)
export type InputStatus = "drawn" | "near" | "none";

export const CLASSES: Record<string, { status: InputStatus; beiming_r3d: string; note?: string }> = {
  // the scene graph
  Object3D: { status: "drawn", beiming_r3d: "Group (with children), its transform composed as three does" },
  Group: { status: "drawn", beiming_r3d: "Group" },
  Scene: { status: "drawn", beiming_r3d: "the composition's 3D; background colour behind it, environment, fog" },
  LOD: { status: "drawn", beiming_r3d: "the level three would draw from the camera this frame" },
  Bone: { status: "none", beiming_r3d: "a skinned mesh's pose (baked into its vertices)" },
  // drawn things
  Mesh: { status: "drawn", beiming_r3d: "Mesh + BufferMesh (its triangles, normals, uvs, vertex colours; a range per geometry group)" },
  SkinnedMesh: { status: "drawn", beiming_r3d: "Mesh + BufferMesh posed on the CPU each frame (bones and morph targets)" },
  InstancedMesh: { status: "drawn", beiming_r3d: "Instances, its copies the frame's matrices and colours (a Mesh a copy under a ShaderMaterial)" },
  BatchedMesh: { status: "drawn", beiming_r3d: "a Mesh per instance: its geometry's range, matrix and colour" },
  Points: { status: "drawn", beiming_r3d: "one Mesh of quads facing the camera, three's point size (attenuated or in pixels), vertex colours" },
  Line: { status: "drawn", beiming_r3d: "Gizmo strip in world space (vertex colours)", note: "lines are drawn 1 pixel wide in WebGL whatever linewidth says; beiming-r3d draws linewidth" },
  LineSegments: { status: "drawn", beiming_r3d: "Gizmo lines (helpers too: AxesHelper, GridHelper, BoxHelper ...)" },
  LineLoop: { status: "drawn", beiming_r3d: "Gizmo strip, closed" },
  Sprite: { status: "drawn", beiming_r3d: "a Mesh quad facing the camera, its centre and rotation" },
  ClippingGroup: { status: "drawn", beiming_r3d: "Group, the meshes inside cut at its planes (clip.ts)" },
  // lights
  AmbientLight: { status: "drawn", beiming_r3d: "AmbientLight (units.ts)" },
  DirectionalLight: { status: "drawn", beiming_r3d: "DirectionalLight with its target, shadows when the canvas has them" },
  PointLight: { status: "drawn", beiming_r3d: "PointLight, its reach where three's falls under half a level", note: "decay other than 2 falls off as the inverse square" },
  SpotLight: { status: "drawn", beiming_r3d: "SpotLight with its target, angle and penumbra", note: "decay other than 2 falls off as the inverse square; a `map` (projected picture) isn't drawn" },
  RectAreaLight: { status: "drawn", beiming_r3d: "RectAreaLight facing its -z, its size times its scale" },
  HemisphereLight: { status: "near", beiming_r3d: "AmbientLight of its two colours' average", note: "beiming-r3d has no sky-and-ground light" },
  LightProbe: { status: "near", beiming_r3d: "AmbientLight of its constant band and a DirectionalLight along its linear band", note: "exact for surfaces facing that light or sideways; its quadratic band is left out" },
  Light: { status: "none", beiming_r3d: "the base class: its subclasses are drawn" },
  // cameras
  Camera: { status: "none", beiming_r3d: "the base class" },
  PerspectiveCamera: { status: "drawn", beiming_r3d: "PerspectiveCamera (zoom as field of view, view offset as `view`)" },
  OrthographicCamera: { status: "drawn", beiming_r3d: "OrthographicCamera (height over zoom)" },
  ArrayCamera: { status: "drawn", beiming_r3d: "PerspectiveCamera (the array's own view)" },
  CubeCamera: { status: "none", beiming_r3d: "a render to a cube texture (beiming-r3d makes its own reflections)" },
  // sound
  AudioListener: { status: "none", beiming_r3d: "sound: beiming-r3d/tone and <Sound3D>" },
  Audio: { status: "none", beiming_r3d: "sound: beiming-r3d/tone" },
  PositionalAudio: { status: "none", beiming_r3d: "sound: <Sound3D>" },
  // materials
  MeshStandardMaterial: { status: "drawn", beiming_r3d: "MeshStandardMaterial (maps, alpha test and blending, sides, uv placement, samplers)", note: "patched by onBeforeCompile: three's own program with the patch, its surface lit by beiming-r3d (patched.ts); a patch past three's lighting is left out" },
  MeshPhysicalMaterial: { status: "drawn", beiming_r3d: "MeshPhysicalMaterial (clearcoat, transmission, ior, thickness, attenuation, anisotropy, specular)", note: "sheen and iridescence are three's; patched by onBeforeCompile: three's own program with the patch, lit by beiming-r3d (sheen, clearcoat and transmission then left out)" },
  MeshBasicMaterial: { status: "drawn", beiming_r3d: "MeshBasicMaterial" },
  MeshLambertMaterial: { status: "drawn", beiming_r3d: "MeshStandardMaterial, roughness 1, metalness 0" },
  MeshPhongMaterial: { status: "near", beiming_r3d: "MeshPhysicalMaterial: its shininess as a roughness, its specular colour as F0 (reflectance and specular tint)", note: "GGX's highlight, not Blinn-Phong's; an F0 above 0.16 (Bevy's highest reflectance) is held there, so a bright specular colour glints less" },
  MeshToonMaterial: { status: "near", beiming_r3d: "MeshToonMaterial, a band per texel of its gradient map" },
  MeshNormalMaterial: { status: "drawn", beiming_r3d: "ThreeShaderMaterial of three's ShaderLib.normal" },
  MeshMatcapMaterial: { status: "drawn", beiming_r3d: "ThreeShaderMaterial of three's ShaderLib.matcap (its matcap, map, colour)" },
  MeshDepthMaterial: { status: "near", beiming_r3d: "MeshBasicMaterial grey", note: "three's depth pass, not a surface" },
  MeshDistanceMaterial: { status: "near", beiming_r3d: "MeshBasicMaterial grey", note: "three's shadow pass, not a surface" },
  ShadowMaterial: { status: "drawn", beiming_r3d: "Mesh shadow=\"catch\": only the shadows falling on it, in its colour and opacity" },
  SpriteMaterial: { status: "drawn", beiming_r3d: "MeshBasicMaterial on the sprite's quad" },
  PointsMaterial: { status: "drawn", beiming_r3d: "MeshBasicMaterial on the points' quads" },
  LineBasicMaterial: { status: "drawn", beiming_r3d: "the Gizmo's colours" },
  LineDashedMaterial: { status: "drawn", beiming_r3d: "the Gizmo's colours, the line cut into its dashes by its line distances" },
  ShaderMaterial: { status: "drawn", beiming_r3d: "ThreeShaderMaterial: its GLSL translated by naga and run with three's built-ins", note: "at most 4 textures, 254 vec4s of uniforms and 4 attributes of its own; a render target's texture is the image beiming-r3d draws it into on its GPU, a depth texture white; onBeforeCompile isn't read" },
  RawShaderMaterial: { status: "drawn", beiming_r3d: "ThreeShaderMaterial: its GLSL translated by naga and run with three's built-ins", note: "at most 4 textures, 254 vec4s of uniforms and 4 attributes of its own; a render target's texture is the image beiming-r3d draws it into on its GPU, a depth texture white; onBeforeCompile isn't read" },
  Material: { status: "none", beiming_r3d: "the base class" },
  // three/webgpu's node materials (TSL): one with no node of its own is the classic material it extends, drawn natively;
  // one with a graph (colorNode, positionNode, ...) on a mesh is compiled to WGSL by three's own WGSLNodeBuilder and run
  // by beiming-r3d's engine (tsl.ts: ThreeShaderMaterial), lit by three's light nodes when it is a lit material
  ...Object.fromEntries(["NodeMaterial", "MeshBasicNodeMaterial", "MeshLambertNodeMaterial", "MeshPhongNodeMaterial", "MeshStandardNodeMaterial", "MeshPhysicalNodeMaterial", "MeshSSSNodeMaterial", "MeshToonNodeMaterial", "MeshMatcapNodeMaterial", "MeshNormalNodeMaterial", "VolumeNodeMaterial"].map((k) => [k, { status: "drawn" as const, beiming_r3d: "its classic material, or its graph as WGSL (ThreeShaderMaterial): a lit one's surface (colour, normal, roughness, metalness, emission, opacity, positionNode) lit by Bevy's lights and shadows", note: "a graph needing more than 4 textures, 254 vec4s of uniforms (uniformArrays included) or 4 attributes of the mesh's own, a storage buffer or a render target is named and drawn flat" }])),
  ...Object.fromEntries(["LineBasicNodeMaterial", "LineDashedNodeMaterial", "Line2NodeMaterial", "PointsNodeMaterial", "SpriteNodeMaterial", "ShadowNodeMaterial"].map((k) => [k, { status: "near" as const, beiming_r3d: "its classic material (lines, points, a sprite, a shadow catcher)", note: "a graph of its own on lines, points or a sprite is drawn flat" }])),
  // helpers: lines (and a plane's mesh), drawn as any lines are
  ...Object.fromEntries(["ArrowHelper", "AxesHelper", "Box3Helper", "BoxHelper", "CameraHelper", "DirectionalLightHelper", "GridHelper", "HemisphereLightHelper", "PlaneHelper", "PointLightHelper", "PolarGridHelper", "SkeletonHelper", "SpotLightHelper"].map((k) => [k, { status: "drawn" as const, beiming_r3d: "its lines as Gizmo lines (an arrow's head and a plane's face as meshes)" }])),
};

/** @react-three/postprocessing's effects (pmndrs postprocessing's classes) inside an <EffectComposer>, and the beiming-r3d
 * effect each becomes (post.ts). A composer's frame is tone-mapped only by its ToneMapping effect. */
export const EFFECTS: Record<string, { status: InputStatus; beiming_r3d: string; note?: string }> = {
  BloomEffect: { status: "near", beiming_r3d: "Bloom (intensity, luminanceThreshold as threshold)", note: "Bevy's energy-conserving bloom, not postprocessing's mipmap blur: a glow of its own size" },
  SelectiveBloomEffect: { status: "near", beiming_r3d: "Bloom", note: "the whole frame's: its selection isn't kept" },
  VignetteEffect: { status: "near", beiming_r3d: "Grade vignette (darkness as intensity, offset as radius)", note: "beiming-r3d's falloff is softer at the corners" },
  ChromaticAberrationEffect: { status: "near", beiming_r3d: "Grade aberration (the offset's length)" },
  HueSaturationEffect: { status: "near", beiming_r3d: "Grade saturation (1 + saturation)", note: "hue isn't turned" },
  BrightnessContrastEffect: { status: "near", beiming_r3d: "Grade midtones (contrast, brightness as lift)" },
  ToneMappingEffect: { status: "drawn", beiming_r3d: "ToneMapping (its mode; ACES's 1/0.6 as a Grade exposure, every pixel before the curve)" },
  DepthOfFieldEffect: { status: "near", beiming_r3d: "DepthOfField (gaussian, worldFocusDistance as focus, bokehScale as its blur)" },
  BokehEffect: { status: "near", beiming_r3d: "DepthOfField (bokeh)", note: "postprocessing's legacy bokeh, its focus as beiming-r3d's" },
  RealisticBokehEffect: { status: "near", beiming_r3d: "DepthOfField (bokeh)", note: "postprocessing's legacy bokeh, its focus as beiming-r3d's" },
  GammaCorrectionEffect: { status: "none", beiming_r3d: "left out: beiming-r3d's output is already encoded for the screen" },
  SMAAEffect: { status: "drawn", beiming_r3d: "AntiAliasing smaa" },
  FXAAEffect: { status: "drawn", beiming_r3d: "AntiAliasing fxaa" },
  SSAOEffect: { status: "near", beiming_r3d: "AmbientOcclusion (Bevy's SSAO)" },
  N8AOPostPass: { status: "near", beiming_r3d: "AmbientOcclusion (Bevy's SSAO)" },
  PixelationEffect: { status: "near", beiming_r3d: "Look pixel (granularity / 5 as the cell)" },
  LensDistortionEffect: { status: "near", beiming_r3d: "LensDistortion (distortion.x as k1)" },
  ...Object.fromEntries(["NoiseEffect", "ScanlineEffect", "SepiaEffect", "DotScreenEffect", "ColorAverageEffect", "ColorDepthEffect", "GridEffect"].map((k) => [k, { status: "drawn" as const, beiming_r3d: "FramePass: its shader in WGSL, read with its own uniforms, blended as its EffectPass blends it (effects.ts)" }])),
  ...Object.fromEntries(["GlitchEffect", "ShockWaveEffect", "LUT3DEffect", "LUTEffect", "ASCIIEffect"].map((k) => [k, { status: "drawn" as const, beiming_r3d: "FramePass: its shader in WGSL, the frame read at its moved uv or its texture (a perturbation map, its characters, its table as a strip of slices) (effects-sampled.ts)" }])),
  TiltShiftEffect: { status: "near", beiming_r3d: "FramePass: the frame blurred outside its band", note: "one Gaussian as wide as its Kawase blur passes; <TiltShift2>'s effect (same name) is drawn as it is" },
  GodRaysEffect: { status: "near", beiming_r3d: "FramePass: rays streaked from the sun's disc on screen, where the depth prepass has nothing nearer", note: "its light source's own mask and the rays' blur aren't drawn" },
  ...Object.fromEntries(["LUT1DEffect", "TextureEffect", "DepthEffect", "OutlineEffect"].map((k) => [k, { status: "none" as const, beiming_r3d: "left out, named once", note: "write it as a beiming-r3d <FramePass> (WESL) outside <R3F>" }])),
};

/** three/webgpu's post nodes (three/addons/tsl/display) in a PostProcessing (RenderPipeline), and the beiming-r3d effect each
 * becomes (tsl-post.ts). The chain starts from its scene pass, which beiming-r3d draws; its output's tone mapping is beiming-r3d's.
 * The arithmetic joining nodes is taken as the beiming-r3d effect's own blend; an Fn of the app's own isn't run. */
export const TSL_POST: Record<string, { status: InputStatus; beiming_r3d: string; note?: string }> = {
  PassNode: { status: "drawn", beiming_r3d: "the frame: its scene seen by its camera" },
  BloomNode: { status: "near", beiming_r3d: "Bloom, added on top (additive: strength x 4 as its intensity, its threshold)", note: "Bevy's bloom, not three's mip blur: a glow of its own size" },
  GTAONode: { status: "near", beiming_r3d: "AmbientOcclusion (Bevy's SSAO)" },
  DepthOfFieldNode: { status: "near", beiming_r3d: "DepthOfField bokeh (focusDistance as focus, bokehScale as its blur)" },
  FXAANode: { status: "drawn", beiming_r3d: "AntiAliasing fxaa" },
  SMAANode: { status: "drawn", beiming_r3d: "AntiAliasing smaa" },
  ...Object.fromEntries(["TRAANode", "TAAUNode"].map((k) => [k, { status: "near" as const, beiming_r3d: "AntiAliasing smaa", note: "temporal anti-aliasing needs the frames before: beiming-r3d draws a frame from that frame alone" }])),
  SSAAPassNode: { status: "near", beiming_r3d: "its scene pass, AntiAliasing msaa" },
  PixelationPassNode: { status: "near", beiming_r3d: "its scene pass, Look pixel (pixelSize as the cell)", note: "its normal and depth edges aren't drawn" },
  ...Object.fromEntries(["FilmNode", "DotScreenNode", "RGBShiftNode", "ChromaticAberrationNode", "Lut3DNode", "sepia", "bleach"].map((k) => [k, { status: "drawn" as const, beiming_r3d: "FramePass: what its setup() builds, in WGSL (effects-tsl.ts)" }])),
  ...Object.fromEntries(["AfterImageNode", "AnaglyphPassNode", "BilateralBlurNode", "DenoiseNode", "FSR1Node", "GaussianBlurNode", "GodraysNode", "LensflareNode", "OutlineNode", "ParallaxBarrierPassNode", "RecurrentDenoiseNode", "RetroPassNode", "SharpenNode", "SobelOperatorNode", "SSGINode", "SSRNode", "SSSNode", "StereoCompositePassNode", "StereoPassNode", "TemporalReprojectNode", "TransitionNode"].map((k) => [k, { status: "none" as const, beiming_r3d: "left out, named once", note: "write it as a beiming-r3d <FramePass> (WESL) outside <R3F>" }])),
};
