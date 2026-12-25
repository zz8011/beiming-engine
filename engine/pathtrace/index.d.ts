// 北冥引擎 · 物理路径追踪确定性场景 SDK 主入口类型声明（D 路线 · 北冥光追，决定 D13）
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

export {
  MAX_WAFER_THICKNESS_M,
  frameSeed,
  placeInCameraFrustum,
  projectBoxToPixels,
  type FrustumCameraLike,
  type FrustumTargetLike,
  type Point3,
  type QuatLike,
  type Vec3Like,
  type WorldBoundsInput,
} from './camera.js';

export {
  HUD_FONT_STACK,
  HUD_LIVE_ATLAS_SHADER,
  HUD_LIVE_ATLAS_WGSL,
  HUD_WAFER_SHADER,
  WAFER_HUD_WGSL,
  createLiveAtlasHudMaterial,
  createWaferHudMaterial,
  enforceWaferThickness,
  type WaferHudMaterial,
  type WaferHudMaterialOptions,
  type WaferShaderFunction,
} from './hud.js';

export interface PathtraceShotSpec {
  id: string;
  in: number;
  out: number;
  [key: string]: unknown;
}

export interface PathtraceShotInfo {
  id: string;
  in: number;
  out: number;
  index: number;
  length: number;
}

export interface PathtraceFilmSpec {
  id?: string;
  title?: string;
  fps?: number;
  dur?: number;
  size?: [number, number];
  output?: {
    width?: number;
    height?: number;
    fps?: number;
    frameCount?: number;
    profile?: string;
  };
  shots?: PathtraceShotSpec[];
  pathtrace?: {
    preset?: string;
    /** 采样数（`spp` / `animaticSpp` / `shotSpp`）由出片命令逐帧下发，场景代码不用读；渲染时读了哪个，改哪个就要全片重渲。 */
    spp?: number;
    animaticSpp?: number;
    denoise?: string;
    seed?: number;
    shotSpp?: Record<string, number>;
    overlay?: string;
  };
  [key: string]: unknown;
}

/** 用 film.json 的 fonts 第一项画好的当前片名：灰度图，一像素一字节，第一行在上。 */
export interface PathtraceTitle {
  text: string;
  /** film.json 里写的字族名：textsAt 照报，质检按它找参考字体。 */
  font: string;
  width: number;
  height: number;
  /** 这张图里的字号（像素）。 */
  em: number;
  alpha: Uint8Array;
}

export interface PathtraceFilmInit {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  seed: number;
  film: PathtraceFilmSpec;
  /** film.json 没写 fonts 的作品是 null。 */
  title: PathtraceTitle | null;
}

export interface PathtraceFrameContext {
  frame: number;
  t: number;
  fps: number;
  width: number;
  height: number;
  frameCount: number;
  shot: string;
  shotInfo: PathtraceShotInfo;
  localFrame: number;
  localT: number;
  shotProgress: number;
  hideTexts: boolean;
  seed: number;
}

export interface PathtraceTextItem {
  id?: string;
  text: string;
  box: [number, number, number, number];
  alpha?: number;
  font?: string;
}

export interface PathtraceFilmInstance {
  scene: unknown;
  camera: unknown;
  options?: Record<string, unknown>;
  renderFrame(frame: number, ctx: PathtraceFrameContext): void;
  textsAt?(frame: number, ctx: PathtraceFrameContext): PathtraceTextItem[];
}

export type PathtraceFilmFactory = (init: PathtraceFilmInit) => PathtraceFilmInstance;

export interface PathtraceRuntimeState {
  frame: number;
  hideTexts: boolean;
}

export interface PathtraceTextTrackSummary {
  id: string;
  text: string;
  firstFrame: number;
  lastFrame: number;
  frameCount: number;
  peakFrame: number;
  peakAlpha: number;
  peakBox: [number, number, number, number];
  font: string | null;
}

export interface PathtraceProbeResult {
  evaluation: 'absolute';
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  seed: number;
  frames: Array<{
    frame: number;
    t: number;
    shot: string;
    items: Array<{
      id: string;
      text: string;
      box: [number, number, number, number];
      alpha: number;
      font: string | null;
    }>;
  }>;
  summary: PathtraceTextTrackSummary[];
}

export interface NormalizedMeta {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  seed: number;
  preset: string;
  shots: PathtraceShotInfo[];
  film: PathtraceFilmSpec;
}

export interface DefinedPathtraceFilm {
  readonly __beimingPathtraceFilm: true;
  readonly evaluation: 'absolute';
  seed: number;
  state: PathtraceRuntimeState;
  handlers: {
    set(
      tx: { set(key: string, value: unknown): void },
      payload: Partial<PathtraceRuntimeState>,
    ): void;
  };
  setup(ctx?: { roomId?: string; seed?: number }): {
    scene: unknown;
    camera: unknown;
    options: Record<string, unknown>;
  };
  frame(f: { time: number; state?: Partial<PathtraceRuntimeState> }): void;
  createInstance(override?: {
    film?: PathtraceFilmSpec;
    width?: number;
    height?: number;
    fps?: number;
  }): { meta: NormalizedMeta; instance: PathtraceFilmInstance };
  probeFilm(override?: {
    film?: PathtraceFilmSpec;
    width?: number;
    height?: number;
    fps?: number;
  }): PathtraceProbeResult;
}

export declare function definePathtraceFilm(factory: PathtraceFilmFactory): DefinedPathtraceFilm;

export type LayerChannelName = 'color' | 'depth' | 'object_index' | 'view_normal';

export declare const LAYER_BRIDGE_FORMAT: 'pathtrace-layers/0.1';
export declare const REQUIRED_LAYER_CHANNELS: readonly ['color', 'depth', 'object_index', 'view_normal'];

export interface LayerImageData<TData extends Uint8Array | Uint8ClampedArray | Uint16Array = Uint8Array | Uint16Array> {
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
  depth: 8 | 16;
  data: TData;
}

export interface EncodeLayerPngInput {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  depth?: 8 | 16;
  data: Uint8Array | Uint8ClampedArray | Uint16Array;
}

export interface LayerChannelDescriptor<TData extends Uint8Array | Uint8ClampedArray | Uint16Array = Uint8Array | Uint8ClampedArray | Uint16Array> {
  width?: number;
  height?: number;
  channels?: 1 | 3 | 4;
  depth?: 8 | 16;
  data: TData;
}

export type LayerChannelInput<TData extends Uint8Array | Uint8ClampedArray | Uint16Array = Uint8Array | Uint8ClampedArray | Uint16Array> =
  | TData
  | LayerChannelDescriptor<TData>;

export interface LayeredFrameSha256 {
  readonly color: string;
  readonly depth: string;
  readonly object_index: string;
  readonly view_normal: string;
}

export interface LayeredFrameManifestEntry {
  readonly index: number;
  readonly depth_unit_m: number;
  readonly sha256?: LayeredFrameSha256;
}

export interface LayeredManifest {
  readonly format: 'pathtrace-layers/0.1';
  readonly width: number;
  readonly height: number;
  readonly frames: readonly LayeredFrameManifestEntry[];
}

export interface WriteLayeredFrameInput {
  frame?: number;
  width: number;
  height: number;
  depthUnitM: number;
  color: LayerChannelInput<Uint8Array | Uint8ClampedArray | Uint16Array>;
  depth: LayerChannelInput<Uint16Array>;
  ids: LayerChannelInput<Uint16Array>;
  normal: LayerChannelInput<Uint8Array | Uint8ClampedArray | Uint16Array>;
  rootDir?: string;
}

export interface ValidateLayeredManifestOptions {
  requireSha256?: boolean;
}

export interface LoadPathtraceLayersOptions {
  rootDir?: string;
  requireSha256?: boolean;
}

export interface TslLayerLookDefaults {
  readonly view: 'final' | 'color' | 'ids' | 'edge' | 'toon';
  readonly split: number;
  readonly outline: {
    readonly width: number;
    readonly color: string;
    readonly tint: number;
    readonly wobble: number;
    readonly warp: number;
    readonly boilFps: number;
    readonly pressure: number;
    readonly inner: number;
    readonly depthThreshold: number;
    readonly normalThreshold: number;
    readonly opacity: number;
  };
  readonly toon: {
    readonly bands: number;
    readonly soft: number;
    readonly lo: number;
    readonly hi: number;
    readonly sky: number;
  };
  readonly kuwahara: {
    readonly radius: number;
    readonly strength: number;
    readonly q: number;
  };
  readonly paper: {
    readonly strength: number;
    readonly scale: number;
  };
}

export interface LoadedPathtraceLayers {
  format: 'pathtrace-layers/0.1';
  frame: number;
  width: number;
  height: number;
  depthUnit: number;
  color: LayerImageData<Uint8Array | Uint16Array>;
  depth: LayerImageData<Uint16Array>;
  ids: LayerImageData<Uint16Array>;
  normal: LayerImageData<Uint8Array | Uint16Array>;
  tslLookDefaults: TslLayerLookDefaults;
}

export interface SyntheticLayerFixtureOptions {
  width?: number;
  height?: number;
  frame?: number;
  depthUnitM?: number;
}

export interface SyntheticLayerFixture {
  format: 'pathtrace-layers/0.1';
  frame: number;
  width: number;
  height: number;
  depthUnitM: number;
  depthUnit: number;
  color: LayerImageData<Uint8Array>;
  depth: LayerImageData<Uint16Array>;
  ids: LayerImageData<Uint16Array>;
  normal: LayerImageData<Uint8Array>;
}

export declare function encodeLayerPng(spec: EncodeLayerPngInput): Uint8Array;
export declare function writeLayeredFrameBundle(outDir: string, spec: WriteLayeredFrameInput): LayeredManifest;
export declare function validateLayeredManifest(manifest: unknown, options?: ValidateLayeredManifestOptions): LayeredManifest;
export declare function loadPathtraceLayersForTsl(dir: string, frame?: number, options?: LoadPathtraceLayersOptions): LoadedPathtraceLayers;
export declare function buildSyntheticLayerFixture(options?: SyntheticLayerFixtureOptions): SyntheticLayerFixture;
