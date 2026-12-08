#![allow(clippy::module_inception)]

mod attributes;
#[cfg(feature = "custom-widget")]
mod custom_widget;
mod element;
mod node;
pub(crate) mod scrollbar;
mod serialize;
mod stylo_data;
#[cfg(feature = "svg")]
mod svg;
mod text;
/// beiming_raea: a text field's history, for Cmd+Z (undo.rs)
pub(crate) mod undo;

pub use attributes::{Attribute, Attributes};
#[cfg(feature = "custom-widget")]
pub use custom_widget::{
    ComputedStyles, CustomWidgetData, CustomWidgetStatus, ProxyRenderContext, Widget,
};
pub use element::{
    CanvasData, DocumentData, ElementData, ImageData, ImageResourceData, LayoutData,
    ListItemLayout, ListItemLayoutPosition, Marker, RasterImageData, SpecialElementData,
    SpecialElementType, Status,
};
pub use node::*;
pub use scrollbar::{ScrollbarColor, ScrollbarRef, ScrollbarWidth};
pub use stylo_data::ComputedStyleRef;
#[cfg(feature = "svg")]
// beiming_raea: css_filter_tree, CSS filter: url() on HTML elements through the named <filter>s (B4a)
pub use svg::{SvgImageData, SvgIntrinsicDimensions, css_clip_tree, css_filter_tree};
pub use text::{GeneratedTextInputEvent, TextBrush, TextInputData, TextLayout};
