// docs/sdk.feature S1b (M1): a Bevy-named entry point, re-exporting what today lives in the files named. Sources move
// into it at M5; until then the old subpaths and this one export the same values.
// beiming-r3d/ui (bevy_ui; drawn by Blitz, blitz-bevy.feature B5): the page.
export { AbsoluteFill, type AbsoluteFillProps } from "@beiming-r3d/video/timeline";
export * from "@beiming-r3d/video/region";
// InputRegion (input-region.tsx) joins when it is committed
export * from "@beiming-r3d/video/panel";
// bevy_ui's Node and Text, and bevy_text's TextSpan, with their values (Val, UiRect, BorderRadius, Overflow)
export { Node, GhostNode, Text, TextSpan, TextShadow, Text2d, UiScale, Viewport, UiTargetCamera, UiTexture, targetImage, ImageNode, InlineImage, type TextureSlicer, type SliceScaleMode, ImagePlugin, FontVariationTag, TextureAtlasLayout, type ImageNodeProps, px, percent, vw, vh, vmin, vmax, auto, UiRect, BorderRadius, CornerRadius, Overflow, OverflowClipMargin, type NodeProps, type TextProps, type TextStyleProps, type TextRunProps, type Text2dProps, type Val } from "@beiming-r3d/render/bevy3d";
export { LinearGradient, RadialGradient, ConicGradient, ColorStop, AngularColorStop, UiPosition, type Gradient, type RadialGradientShape, type InterpolationColorSpace } from "@beiming-r3d/render/bevy3d";
export { GridTrack, RepeatedGridTrack, GridPlacement, type GridTrackRepetition, type GridAutoFlow, type MinTrackSizingFunction, type MaxTrackSizingFunction, FontAtlasSet, type FontAtlas, FontCx, FontSource, type GenericFontFamily } from "@beiming-r3d/render/bevy3d";
export { Rot2, Val2, UiTransform, BoxShadow, BoxShadowSamples, type ShadowStyle } from "@beiming-r3d/render/bevy3d";
export type { Popover, PopoverPlacement } from "@beiming-r3d/render/bevy3d";
export { MaterialNode, type MaterialNodeProps } from "@beiming-r3d/render/bevy3d";
export { FontFeatureTag, FontWidth } from "@beiming-r3d/render/bevy3d";
export { GlobalUiDebugOptions, type UiDebugOptions } from "@beiming-r3d/render/bevy3d";
export type { IgnoreScroll } from "@beiming-r3d/render/bevy3d";
export { Scrollbar, ScrollbarThumb, type ScrollbarProps, type ScrollbarThumbProps, type ControlOrientation } from "@beiming-r3d/render/bevy3d";
// bevy_text's EditableText on a Node, its caret drawn while it has focus (docs/control.feature FC0a)
export { EditableText, type EditableTextProps, type TextCursorStyle } from "@beiming-r3d/render/bevy3d";
