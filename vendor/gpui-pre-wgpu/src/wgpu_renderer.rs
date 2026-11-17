// Modified for gpui-pre (snapshot of zed@f126950): adapt device queues and sRGB detection to wgpu 30.0.1.
use crate::damage::{self, Damage, DamageRect, TileHashes};
use crate::{CompositorGpuHint, DeviceErrorState, WgpuAtlas, WgpuContext};
use anyhow::{Context as _, Result};
use bytemuck::{Pod, Zeroable};
use collections::FxHashMap;
use gpui::{
    AtlasTextureId, Bounds, DevicePixels, GpuSpecs, PaintedPath, PrimitiveBatch, ScaledPixels,
    Scene, Size, get_gamma_correction_ratios, quad_depth, quad_depth_scale,
};
use log::warn;
#[cfg(not(target_family = "wasm"))]
use raw_window_handle::{HasDisplayHandle, HasWindowHandle};
use smallvec::SmallVec;
use std::cell::{Cell, RefCell};
use std::num::NonZeroU64;
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;

const MAX_INSTANCE_BUFFER_SIZE: u64 = 256 * 1024 * 1024;

const INSTANCE_TEXTURE_TEXEL_SIZE: u64 = 16;

/// Shader variant for backends with storage buffer support: the shared shader
/// logic plus the storage-buffer instance transport.
const STORAGE_BUFFER_SHADERS: &str = concat!(
    include_str!("shaders.wgsl"),
    include_str!("shaders_storage.wgsl"),
);

/// Shader variant for WebGL2, which has no storage buffers: the shared shader
/// logic plus the texture-based instance transport.
const WEBGL_SHADERS: &str = concat!(
    include_str!("shaders.wgsl"),
    include_str!("shaders_webgl.wgsl"),
);

/// Subpixel text rendering requires dual-source blending, which WebGL2 lacks, so
/// this variant only ever runs with the storage-buffer transport. The `enable`
/// directive must precede all declarations.
const SUBPIXEL_SHADERS: &str = concat!(
    "enable dual_source_blending;\n",
    include_str!("shaders.wgsl"),
    include_str!("shaders_storage.wgsl"),
    include_str!("shaders_subpixel.wgsl"),
);

/// HERDR: partial redraw (see `damage.rs`). Clears damaged rectangles of the retained frame;
/// the clear color comes from the blend constant, so the shader needs no bindings.
const RETAINED_CLEAR_SHADER: &str = r#"
@vertex
fn vs_fullscreen(@builtin(vertex_index) vertex_id: u32) -> @builtin(position) vec4<f32> {
    let uv = vec2<f32>(f32((vertex_id << 1u) & 2u), f32(vertex_id & 2u));
    return vec4<f32>(uv * 2.0 - vec2<f32>(1.0), 0.0, 1.0);
}

@fragment
fn fs_clear() -> @location(0) vec4<f32> {
    return vec4<f32>(1.0);
}
"#;

/// HERDR: partial redraw: copies the retained frame, pixel for pixel, to the target.
const RETAINED_BLIT_SHADER: &str = r#"
@group(0) @binding(0) var t_frame: texture_2d<f32>;

@vertex
fn vs_fullscreen(@builtin(vertex_index) vertex_id: u32) -> @builtin(position) vec4<f32> {
    let uv = vec2<f32>(f32((vertex_id << 1u) & 2u), f32(vertex_id & 2u));
    return vec4<f32>(uv * 2.0 - vec2<f32>(1.0), 0.0, 1.0);
}

@fragment
fn fs_blit(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
    return textureLoad(t_frame, vec2<i32>(position.xy), 0);
}
"#;

/// HERDR: whether windows redraw only what changed since the last frame (`damage.rs`).
/// `HERDR_RENDER_PARTIAL=1` turns it on for every adapter, `=cpu` only for software
/// rasterizers (llvmpipe, lavapipe, WARP), where full redraws cost the most.
fn partial_redraw_requested(adapter: &wgpu::AdapterInfo) -> bool {
    let enabled = match std::env::var("HERDR_RENDER_PARTIAL")
        .as_deref()
        .map(str::trim)
    {
        Ok("1" | "on" | "true" | "all") => true,
        Ok("cpu" | "auto" | "software") => adapter.device_type == wgpu::DeviceType::Cpu,
        _ => false,
    };
    if enabled {
        log::info!(
            "partial redraw enabled for {} ({:?}, {:?})",
            adapter.name,
            adapter.backend,
            adapter.device_type
        );
    }
    enabled
}

/// HERDR (HERDR_LATENCY_EXPERIMENT): `HERDR_TEST_PRESENT_MODE=fifo|immediate|mailbox|fifo-relaxed`
/// picks the window's presentation mode, for latency tests.
fn test_present_mode() -> Option<wgpu::PresentMode> {
    let mode = std::env::var("HERDR_TEST_PRESENT_MODE").ok()?;
    match mode.trim().to_ascii_lowercase().as_str() {
        "fifo" => Some(wgpu::PresentMode::Fifo),
        "immediate" => Some(wgpu::PresentMode::Immediate),
        "mailbox" => Some(wgpu::PresentMode::Mailbox),
        "fifo-relaxed" | "fifo_relaxed" | "fiforelaxed" => Some(wgpu::PresentMode::FifoRelaxed),
        _ => None,
    }
}

/// HERDR: opt-in frame diagnostics, read once.
///
/// `HERDR_RENDER_TRACE=1` prints one `[HERDR_RENDER_TRACE]` line per window frame to stderr:
/// CLOCK_MONOTONIC start time, how long acquiring, encoding+submitting and presenting took,
/// what partial redraw redrew, and what the scene contains. `HERDR_RENDER_TRACE=sync` also
/// waits for the GPU (or CPU rasterizer) to finish before presenting, so `raster_us` and
/// `present_us` separate drawing from handing the frame to the window system (this
/// serializes the two, so use it to measure, not to compare latency).
///
/// `HERDR_RENDER_SKIP=quads,shadows,paths,underlines,mono,subpixel,poly` leaves those
/// primitive kinds out of every frame, to measure what each costs (the window will look
/// wrong while it is set).
struct RenderDiagnostics {
    trace: bool,
    sync: bool,
    skip: SkipKinds,
}

#[derive(Default)]
struct SkipKinds {
    quads: bool,
    shadows: bool,
    paths: bool,
    underlines: bool,
    monochrome: bool,
    subpixel: bool,
    polychrome: bool,
}

fn render_diagnostics() -> &'static RenderDiagnostics {
    static DIAGNOSTICS: std::sync::OnceLock<RenderDiagnostics> = std::sync::OnceLock::new();
    DIAGNOSTICS.get_or_init(|| {
        let trace = std::env::var("HERDR_RENDER_TRACE").unwrap_or_default();
        let trace = trace.trim();
        let mut skip = SkipKinds::default();
        for kind in std::env::var("HERDR_RENDER_SKIP")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
        {
            match kind {
                "quads" => skip.quads = true,
                "shadows" => skip.shadows = true,
                "paths" => skip.paths = true,
                "underlines" => skip.underlines = true,
                "mono" => skip.monochrome = true,
                "subpixel" => skip.subpixel = true,
                "poly" => skip.polychrome = true,
                _ => {}
            }
        }
        RenderDiagnostics {
            trace: !trace.is_empty() && trace != "0",
            sync: trace == "sync",
            skip,
        }
    })
}

/// `std::time::Instant::now` panics on wasm, where frame timing is simply left out.
fn timestamp() -> Option<std::time::Instant> {
    #[cfg(not(target_family = "wasm"))]
    {
        Some(std::time::Instant::now())
    }
    #[cfg(target_family = "wasm")]
    {
        None
    }
}

fn micros_between(start: Option<std::time::Instant>, end: Option<std::time::Instant>) -> u128 {
    match (start, end) {
        (Some(start), Some(end)) => end.saturating_duration_since(start).as_micros(),
        _ => 0,
    }
}

/// CLOCK_MONOTONIC in nanoseconds, the clock Python's `time.monotonic_ns()` reads, so trace
/// lines can be lined up with when a terminal program wrote its output.
fn monotonic_ns() -> u128 {
    #[cfg(unix)]
    {
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `now` is a valid, writable timespec.
        if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut now) } == 0 {
            return now.tv_sec as u128 * 1_000_000_000 + now.tv_nsec as u128;
        }
        0
    }
    #[cfg(not(unix))]
    {
        0
    }
}

/// What the scene holds, for `HERDR_RENDER_TRACE`: primitive counts and the area they cover
/// (thousands of pixels, overlaps counted every time), i.e. how much each kind rasterizes.
fn scene_inventory(scene: &Scene) -> String {
    fn kpx(bounds: &Bounds<ScaledPixels>, mask: &Bounds<ScaledPixels>, grow: f32) -> f64 {
        let x0 = (bounds.origin.x.0 - grow).max(mask.origin.x.0);
        let y0 = (bounds.origin.y.0 - grow).max(mask.origin.y.0);
        let x1 = (bounds.origin.x.0 + bounds.size.width.0 + grow)
            .min(mask.origin.x.0 + mask.size.width.0);
        let y1 = (bounds.origin.y.0 + bounds.size.height.0 + grow)
            .min(mask.origin.y.0 + mask.size.height.0);
        f64::from((x1 - x0).max(0.0) * (y1 - y0).max(0.0)) / 1000.0
    }
    let quad_kpx: f64 = scene
        .quads
        .iter()
        .map(|q| kpx(&q.bounds, &q.content_mask.bounds, 0.0))
        .sum();
    let shadow_kpx: f64 = scene
        .shadows
        .iter()
        .map(|s| {
            kpx(
                &s.bounds,
                &s.content_mask.bounds,
                3.0 * s.blur_radius.0.abs(),
            )
        })
        .sum();
    let path_kpx: f64 = scene
        .paths
        .iter()
        .map(|path| {
            let [x0, y0, x1, y1] = damage::path_area(path);
            f64::from((x1 - x0).max(0.0) * (y1 - y0).max(0.0)) / 1000.0
        })
        .sum();
    let mono_kpx: f64 = scene
        .monochrome_sprites
        .iter()
        .map(|s| kpx(&s.bounds, &s.content_mask.bounds, 0.0))
        .sum();
    let subpixel_kpx: f64 = scene
        .subpixel_sprites
        .iter()
        .map(|s| kpx(&s.bounds, &s.content_mask.bounds, 0.0))
        .sum();
    let poly_kpx: f64 = scene
        .polychrome_sprites
        .iter()
        .map(|s| kpx(&s.bounds, &s.content_mask.bounds, 0.0))
        .sum();
    let mut batches = 0;
    let mut path_batches = 0;
    for batch in scene.batches() {
        batches += 1;
        if matches!(batch, PrimitiveBatch::Paths(_)) {
            path_batches += 1;
        }
    }
    format!(
        "batches={batches} quads={} quad_kpx={:.0} shadows={} shadow_kpx={:.0} paths={} \
         path_batches={path_batches} path_kpx={:.0} underlines={} mono={} mono_kpx={:.0} \
         subpixel={} subpixel_kpx={:.0} poly={} poly_kpx={:.0}",
        scene.quads.len(),
        quad_kpx,
        scene.shadows.len(),
        shadow_kpx,
        scene.paths.len(),
        path_kpx,
        scene.underlines.len(),
        scene.monochrome_sprites.len(),
        mono_kpx,
        scene.subpixel_sprites.len(),
        subpixel_kpx,
        scene.polychrome_sprites.len(),
        poly_kpx,
    )
}

/// The instances of one batch to draw: all of them, or (partial redraw) per damaged
/// rectangle the runs of instances that can reach it, drawn through that rectangle's scissor.
enum Draws {
    All(Range<u32>),
    Runs(SmallVec<[(DamageRect, Range<u32>); 8]>),
}

impl Draws {
    fn new<T>(
        instances: &[T],
        range: Range<usize>,
        scissors: Option<&[DamageRect]>,
        area: impl Fn(&T) -> [f32; 4],
    ) -> Self {
        match scissors {
            None => Draws::All(instance_range(range)),
            Some(rects) => {
                let start = range.start as u32;
                let mut runs = damage::visible_runs(&instances[range], rects, area);
                for (_, run) in &mut runs {
                    *run = start + run.start..start + run.end;
                }
                Draws::Runs(runs)
            }
        }
    }

    /// A path batch's tiles: per damaged rectangle one of the batch's paths reaches, all of
    /// them (they are written per frame, not kept in the scene to cull one by one).
    fn paths(
        paths: &[PaintedPath],
        tiles: Range<usize>,
        scissors: Option<&[DamageRect]>,
    ) -> Self {
        let tiles = instance_range(tiles);
        match scissors {
            Some(rects) if !tiles.is_empty() => {
                let areas: SmallVec<[[f32; 4]; 8]> = paths.iter().map(damage::path_area).collect();
                Draws::Runs(
                    rects
                        .iter()
                        .filter(|rect| areas.iter().any(|area| rect.reaches(area)))
                        .map(|rect| (*rect, tiles.clone()))
                        .collect(),
                )
            }
            _ => Draws::All(tiles),
        }
    }

    /// The same draws for a pass that reads its `count` instances back to front, where
    /// instance `i` draws element `count - 1 - i` (`vs_opaque_quad`).
    fn mirrored(self, count: u32) -> Self {
        match self {
            Draws::All(range) => Draws::All(count - range.end..count - range.start),
            Draws::Runs(mut runs) => {
                for (_, run) in &mut runs {
                    *run = count - run.end..count - run.start;
                }
                Draws::Runs(runs)
            }
        }
    }

    fn is_empty(&self) -> bool {
        match self {
            Draws::All(range) => range.is_empty(),
            Draws::Runs(runs) => runs.is_empty(),
        }
    }

    /// Issues the draws; `first_instance` offsets the instance ranges into the binding.
    fn draw(&self, pass: &mut wgpu::RenderPass<'_>, first_instance: u32) {
        match self {
            Draws::All(range) => pass.draw(
                0..4,
                first_instance + range.start..first_instance + range.end,
            ),
            Draws::Runs(runs) => {
                let mut scissor = None;
                for (rect, run) in runs {
                    if scissor != Some(*rect) {
                        pass.set_scissor_rect(rect.x, rect.y, rect.width, rect.height);
                        scissor = Some(*rect);
                    }
                    pass.draw(0..4, first_instance + run.start..first_instance + run.end);
                }
            }
        }
    }
}

/// Draws through each damage rectangle in turn, or once without a scissor.
fn draw_scissored(
    pass: &mut wgpu::RenderPass<'_>,
    scissors: Option<&[DamageRect]>,
    mut draw: impl FnMut(&mut wgpu::RenderPass<'_>),
) {
    match scissors {
        None => draw(pass),
        Some(rects) => {
            for rect in rects {
                pass.set_scissor_rect(rect.x, rect.y, rect.width, rect.height);
                draw(pass);
            }
        }
    }
}

fn least_common_multiple(left: u64, right: u64) -> u64 {
    let mut first = left;
    let mut second = right;
    while second != 0 {
        let remainder = first % second;
        first = second;
        second = remainder;
    }
    left / first * right
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct GlobalParams {
    viewport_size: [f32; 2],
    path_paint_base: u32,
    path_curve_base: u32,
    depth_scale: f32,
    quad_count: u32,
    premultiplied_alpha: u32,
    pad: u32,
}

const DEPTH_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;

struct DepthTexture {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct PodBounds {
    origin: [f32; 2],
    size: [f32; 2],
}

impl From<Bounds<ScaledPixels>> for PodBounds {
    fn from(bounds: Bounds<ScaledPixels>) -> Self {
        Self {
            origin: [bounds.origin.x.0, bounds.origin.y.0],
            size: [bounds.size.width.0, bounds.size.height.0],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct SurfaceParams {
    bounds: PodBounds,
    content_mask: PodBounds,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct GammaParams {
    gamma_ratios: [f32; 4],
    grayscale_enhanced_contrast: f32,
    subpixel_enhanced_contrast: f32,
    is_bgr: u32,
    _pad: u32,
}

pub struct WgpuSurfaceConfig {
    pub size: Size<DevicePixels>,
    pub transparent: bool,
    /// Preferred presentation mode. When `Some`, the renderer will use this
    /// mode if supported by the surface, falling back to `Fifo`.
    /// When `None`, defaults to `Fifo` (VSync).
    ///
    /// Mobile platforms may prefer `Mailbox` (triple-buffering) to avoid
    /// blocking in `get_current_texture()` during lifecycle transitions.
    pub preferred_present_mode: Option<wgpu::PresentMode>,
}

struct WgpuPipelines {
    quads: wgpu::RenderPipeline,
    opaque_quads: wgpu::RenderPipeline,
    shadows: wgpu::RenderPipeline,
    path_tiles: wgpu::RenderPipeline,
    underlines: wgpu::RenderPipeline,
    mono_sprites: wgpu::RenderPipeline,
    subpixel_sprites: Option<wgpu::RenderPipeline>,
    poly_sprites: wgpu::RenderPipeline,
    #[allow(dead_code)]
    surfaces: wgpu::RenderPipeline,
    premultiplied_alpha: bool,
}

/// One frame allocation of instance data, ready to bind.
struct InstanceBinding {
    bind_group: wgpu::BindGroup,
    /// Index of the allocation's first instance within the bound data. Always
    /// zero on the storage-buffer path, where the binding offset already
    /// positions the array; on the WebGL texture path the shader indexes the
    /// shared instance texture absolutely, so draws must offset their
    /// instance (or vertex) ranges by this value.
    first_instance: u32,
}

struct PathTileBinding {
    tiles: InstanceBinding,
    paint_base: u32,
    curve_base: u32,
}

/// Where one array of instance data was written this frame.
struct InstanceAllocation {
    offset: u64,
    size: u64,
    first_instance: u32,
}

struct InstanceBindings {
    quads: InstanceBinding,
    shadows: InstanceBinding,
    path_tiles: PathTileBinding,
    underlines: InstanceBinding,
    monochrome_sprites: InstanceBinding,
    subpixel_sprites: InstanceBinding,
    polychrome_sprites: InstanceBinding,
}

struct WgpuBindGroupLayouts {
    globals: wgpu::BindGroupLayout,
    instances: wgpu::BindGroupLayout,
    path_tiles: wgpu::BindGroupLayout,
    texture: wgpu::BindGroupLayout,
    surfaces: wgpu::BindGroupLayout,
}

/// Shared GPU context reference, used to coordinate device recovery across multiple windows.
pub type GpuContext = Rc<RefCell<Option<WgpuContext>>>;

enum InstanceData {
    Storage(wgpu::Buffer),
    // WebGL2 has no storage buffers. A uint texture keeps the records available to both shader
    // stages while preserving integer and floating-point bit patterns exactly.
    Texture {
        texture: wgpu::Texture,
        view: wgpu::TextureView,
        width: u32,
        height: u32,
    },
}

/// GPU resources that must be dropped together during device recovery.
struct WgpuResources {
    device: Arc<wgpu::Device>,
    queue: Arc<wgpu::Queue>,
    pipelines: WgpuPipelines,
    bind_group_layouts: WgpuBindGroupLayouts,
    atlas_sampler: wgpu::Sampler,
    atlas_texture_bind_groups: FxHashMap<AtlasTextureId, CachedTextureBindGroup>,
    globals_buffer: wgpu::Buffer,
    globals_bind_group: wgpu::BindGroup,
    instance_data: InstanceData,
    // HERDR: partial redraw state, created on first use.
    retained_pipelines: Option<RetainedPipelines>,
    retained_frame: Option<RetainedFrame>,
}

/// HERDR: pipelines that clear damaged rectangles of the retained frame and copy it out.
struct RetainedPipelines {
    clear: wgpu::RenderPipeline,
    blit: wgpu::RenderPipeline,
    blit_layout: wgpu::BindGroupLayout,
    format: wgpu::TextureFormat,
}

/// HERDR: the last frame's pixels, kept so the next frame redraws only what changed.
struct RetainedFrame {
    view: wgpu::TextureView,
    blit_bind_group: wgpu::BindGroup,
    size: Size<DevicePixels>,
    format: wgpu::TextureFormat,
    /// What the texture shows; `None` until a complete frame was drawn into it.
    contents: Option<RetainedContents>,
}

struct RetainedContents {
    tiles: TileHashes,
    key: RetainedKey,
}

/// Everything besides the scene that decides a frame's pixels. A change redraws everything.
#[derive(PartialEq)]
struct RetainedKey {
    premultiplied_alpha: bool,
    clear_color: [u64; 4],
    is_bgr: bool,
    atlas_epoch: u64,
}

/// What a submitted frame redrew, for `HERDR_RENDER_TRACE`.
struct FrameReport {
    submission: wgpu::SubmissionIndex,
    partial: bool,
    full: bool,
    redrawn_pixels: u64,
    rects: usize,
    hash_micros: u128,
}

struct CachedTextureBindGroup {
    texture_generation: u64,
    bind_group: wgpu::BindGroup,
}

impl WgpuResources {
    /// HERDR: the retained frame may not match what was drawn (GPU errors); redraw it all.
    fn forget_retained_frame(&mut self) {
        if let Some(frame) = self.retained_frame.as_mut() {
            frame.contents = None;
        }
    }
}

struct WgpuRendererCore {
    resources: WgpuResources,
    atlas: Arc<WgpuAtlas>,
    gamma_offset: u64,
    instance_data_capacity: u64,
    max_instance_data_size: u64,
    instance_data_alignment: u64,
    uses_webgl_instance_data: bool,
    rendering_params: RenderingParameters,
    is_bgr: bool,
    dual_source_blending: bool,
    transient_attachments: bool,
    adapter_info: wgpu::AdapterInfo,
    depth_texture: Option<DepthTexture>,
    /// Read by the headless renderer to create its render target, and (HERDR) by partial
    /// redraw for its retained frame.
    target_format: wgpu::TextureFormat,
    max_texture_size: u32,
    // HERDR: windows redraw only damaged tiles (`partial_redraw_requested`).
    partial_redraw: bool,
    // HERDR: set while recording when something could not be drawn (a sprite texture the
    // atlas released), so the retained frame is not trusted.
    frame_incomplete: Cell<bool>,
}

/// GPU resources of a windowed renderer. A surface is only ever configured against the
/// device that owns `core`, so it cannot outlive it: there is no surface-only state.
enum RendererState {
    /// Frames can be drawn.
    Ready {
        surface: wgpu::Surface<'static>,
        core: WgpuRendererCore,
    },
    /// The native surface is gone (Android `TerminateWindow`, browser context loss) but
    /// the device, pipelines, and atlas remain so `replace_surface` can resume without
    /// re-uploading cached textures.
    Unconfigured { core: WgpuRendererCore },
    /// Released by `destroy`, or dropped for a device recovery that has not succeeded yet.
    Released,
}

pub struct WgpuRenderer {
    /// Shared GPU context for device recovery coordination (unused on WASM).
    #[allow(dead_code)]
    context: Option<GpuContext>,
    /// Compositor GPU hint for adapter selection (unused on WASM).
    #[allow(dead_code)]
    compositor_gpu: Option<CompositorGpuHint>,
    state: RendererState,
    surface_config: wgpu::SurfaceConfiguration,
    atlas: Arc<WgpuAtlas>,
    transparent_alpha_mode: wgpu::CompositeAlphaMode,
    opaque_alpha_mode: wgpu::CompositeAlphaMode,
    max_texture_size: u32,
    is_bgr: bool,
    failed_frame_count: u32,
    device_errors: Arc<DeviceErrorState>,
    observed_error_generation: u64,
    last_surface_error: Option<String>,
    needs_redraw: bool,
    // HERDR: atlas validity must outlive the consumable redraw request.
    scene_valid: bool,
}

impl WgpuRenderer {
    // HERDR: requesting a redraw must not make the old atlas-backed scene capturable.
    fn invalidate_scene(&mut self) {
        self.scene_valid = false;
        self.needs_redraw = true;
    }
    fn core(&self) -> Option<&WgpuRendererCore> {
        match &self.state {
            RendererState::Ready { core, .. } | RendererState::Unconfigured { core } => Some(core),
            RendererState::Released => None,
        }
    }

    fn core_mut(&mut self) -> Option<&mut WgpuRendererCore> {
        match &mut self.state {
            RendererState::Ready { core, .. } | RendererState::Unconfigured { core } => Some(core),
            RendererState::Released => None,
        }
    }

    /// Creates a new WgpuRenderer from raw window handles.
    ///
    /// The `gpu_context` is a shared reference that coordinates GPU context across
    /// multiple windows. The first window to create a renderer will initialize the
    /// context; subsequent windows will share it.
    ///
    /// # Safety
    /// The caller must ensure that the window handle remains valid for the lifetime
    /// of the returned renderer.
    #[cfg(not(target_family = "wasm"))]
    pub fn new<W>(
        gpu_context: GpuContext,
        window: &W,
        config: WgpuSurfaceConfig,
        compositor_gpu: Option<CompositorGpuHint>,
    ) -> anyhow::Result<Self>
    where
        W: HasWindowHandle + HasDisplayHandle + std::fmt::Debug + Send + Sync + Clone + 'static,
    {
        let window_handle = window
            .window_handle()
            .map_err(|e| anyhow::anyhow!("Failed to get window handle: {e}"))?;

        let target = wgpu::SurfaceTargetUnsafe::RawHandle {
            // Fall back to the display handle already provided via InstanceDescriptor::display.
            raw_display_handle: None,
            raw_window_handle: window_handle.as_raw(),
        };

        // Use the existing context's instance if available, otherwise create a new one.
        // The surface must be created with the same instance that will be used for
        // adapter selection, otherwise wgpu will panic.
        let instance = gpu_context
            .borrow()
            .as_ref()
            .map(|ctx| ctx.instance.clone())
            .unwrap_or_else(|| WgpuContext::instance(Some(Box::new(window.clone()))));

        // Safety: The caller guarantees that the window handle is valid for the
        // lifetime of this renderer. In practice, the RawWindow struct is created
        // from the native window handles and the surface is dropped before the window.
        let surface = unsafe {
            instance
                .create_surface_unsafe(target)
                .map_err(|e| anyhow::anyhow!("Failed to create surface: {e}"))?
        };

        let mut ctx_ref = gpu_context.borrow_mut();
        let surface_configured = ctx_ref.is_none();
        let context = match ctx_ref.as_mut() {
            Some(context) => {
                context.check_compatible_with_surface(&surface)?;
                context
            }
            None => ctx_ref.insert(WgpuContext::new(
                instance,
                &surface,
                &config,
                compositor_gpu,
            )?),
        };

        let atlas = Arc::new(WgpuAtlas::from_context(context));

        Self::new_internal(
            Some(Rc::clone(&gpu_context)),
            context,
            surface,
            config,
            surface_configured,
            compositor_gpu,
            atlas,
        )
    }

    #[cfg(target_family = "wasm")]
    pub fn new_from_canvas(
        context: &WgpuContext,
        canvas: &web_sys::HtmlCanvasElement,
        config: WgpuSurfaceConfig,
    ) -> anyhow::Result<Self> {
        let surface = context
            .instance
            .create_surface(wgpu::SurfaceTarget::Canvas(canvas.clone()))
            .map_err(|e| anyhow::anyhow!("Failed to create surface: {e}"))?;
        Self::new_from_surface(context, surface, config)
    }

    #[cfg(target_family = "wasm")]
    #[allow(clippy::arc_with_non_send_sync)]
    pub fn new_from_surface(
        context: &WgpuContext,
        surface: wgpu::Surface<'static>,
        config: WgpuSurfaceConfig,
    ) -> anyhow::Result<Self> {
        let atlas = Arc::new(WgpuAtlas::from_context(context));
        Self::new_internal(None, context, surface, config, false, None, atlas)
    }

    /// Returns the surface configuration for `config`, along with the transparent and
    /// opaque alpha modes that the surface supports.
    pub(crate) fn surface_configuration(
        surface: &wgpu::Surface<'_>,
        adapter: &wgpu::Adapter,
        device: &wgpu::Device,
        config: &WgpuSurfaceConfig,
    ) -> anyhow::Result<(
        wgpu::SurfaceConfiguration,
        wgpu::CompositeAlphaMode,
        wgpu::CompositeAlphaMode,
    )> {
        let surface_caps = surface.get_capabilities(adapter);
        let preferred_formats = [
            wgpu::TextureFormat::Bgra8Unorm,
            wgpu::TextureFormat::Rgba8Unorm,
        ];
        let surface_format = preferred_formats
            .iter()
            .find(|f| surface_caps.formats.contains(f))
            .copied()
            .or_else(|| {
                surface_caps
                    .formats
                    .iter()
                    .find(|format| !format.is_srgb())
                    .copied()
            })
            .or_else(|| surface_caps.formats.first().copied())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Surface reports no supported texture formats for adapter {:?}",
                    adapter.get_info().name
                )
            })?;

        let pick_alpha_mode =
            |preferences: &[wgpu::CompositeAlphaMode]| -> anyhow::Result<wgpu::CompositeAlphaMode> {
                preferences
                    .iter()
                    .find(|p| surface_caps.alpha_modes.contains(p))
                    .copied()
                    .or_else(|| surface_caps.alpha_modes.first().copied())
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "Surface reports no supported alpha modes for adapter {:?}",
                            adapter.get_info().name
                        )
                    })
            };

        let transparent_alpha_mode = pick_alpha_mode(&[
            wgpu::CompositeAlphaMode::PreMultiplied,
            wgpu::CompositeAlphaMode::Inherit,
        ])?;

        let opaque_alpha_mode = pick_alpha_mode(&[
            wgpu::CompositeAlphaMode::Opaque,
            wgpu::CompositeAlphaMode::Inherit,
        ])?;

        let alpha_mode = if config.transparent {
            transparent_alpha_mode
        } else {
            opaque_alpha_mode
        };

        let max_texture_size = device.limits().max_texture_dimension_2d;

        let requested_width = config.size.width.0 as u32;
        let requested_height = config.size.height.0 as u32;
        let clamped_width = requested_width.min(max_texture_size);
        let clamped_height = requested_height.min(max_texture_size);

        if clamped_width != requested_width || clamped_height != requested_height {
            warn!(
                "Requested surface size ({}, {}) exceeds maximum texture dimension {}. \
                 Clamping to ({}, {}). Window content may not fill the entire window.",
                requested_width, requested_height, max_texture_size, clamped_width, clamped_height
            );
        }

        // HERDR (HERDR_LATENCY_EXPERIMENT): `HERDR_TEST_PRESENT_MODE` overrides the window's
        // presentation mode for latency tests; an unsupported mode falls back to Fifo as usual.
        let requested_present_mode = test_present_mode().or(config.preferred_present_mode);
        let present_mode = requested_present_mode
            .filter(|mode| surface_caps.present_modes.contains(mode))
            .unwrap_or(wgpu::PresentMode::Fifo);
        if std::env::var_os("HERDR_TEST_PRESENT_MODE").is_some()
            || std::env::var_os("HERDR_TEST_GPU_BACKEND").is_some()
        {
            eprintln!(
                "[HERDR_LATENCY_EXPERIMENT] requested={requested_present_mode:?} \
                 chosen={present_mode:?} available={:?}",
                surface_caps.present_modes
            );
        }

        let surface_config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format: surface_format,
            color_space: wgpu::SurfaceColorSpace::Auto,
            width: clamped_width.max(1),
            height: clamped_height.max(1),
            present_mode,
            desired_maximum_frame_latency: 2,
            alpha_mode,
            view_formats: vec![],
        };

        Ok((surface_config, transparent_alpha_mode, opaque_alpha_mode))
    }

    fn new_internal(
        gpu_context: Option<GpuContext>,
        context: &WgpuContext,
        surface: wgpu::Surface<'static>,
        config: WgpuSurfaceConfig,
        surface_configured: bool,
        compositor_gpu: Option<CompositorGpuHint>,
        atlas: Arc<WgpuAtlas>,
    ) -> anyhow::Result<Self> {
        let (surface_config, transparent_alpha_mode, opaque_alpha_mode) =
            Self::surface_configuration(&surface, &context.adapter, &context.device, &config)?;
        // Adapter selection configures the surface with this same configuration when it
        // creates the context, so only configure it here when that did not happen.
        if !surface_configured {
            surface.configure(&context.device, &surface_config);
        }

        let surface_format = surface_config.format;
        let alpha_mode = surface_config.alpha_mode;
        let max_texture_size = context.device.limits().max_texture_dimension_2d;
        let core = WgpuRendererCore::new(context, atlas.clone(), surface_format, alpha_mode);

        Ok(Self {
            context: gpu_context,
            compositor_gpu,
            state: RendererState::Ready { surface, core },
            surface_config,
            atlas,
            transparent_alpha_mode,
            opaque_alpha_mode,
            max_texture_size,
            is_bgr: false,
            failed_frame_count: 0,
            device_errors: Arc::clone(context.errors()),
            observed_error_generation: 0,
            last_surface_error: None,
            needs_redraw: false,
            scene_valid: true,
        })
    }
}

impl WgpuRendererCore {
    fn create_bind_group_layouts(
        device: &wgpu::Device,
        uses_webgl_instance_data: bool,
    ) -> WgpuBindGroupLayouts {
        let globals =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("globals_layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Uniform,
                            has_dynamic_offset: false,
                            min_binding_size: NonZeroU64::new(
                                std::mem::size_of::<GlobalParams>() as u64
                            ),
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Uniform,
                            has_dynamic_offset: false,
                            min_binding_size: NonZeroU64::new(
                                std::mem::size_of::<GammaParams>() as u64
                            ),
                        },
                        count: None,
                    },
                ],
            });

        let instance_data_entry = wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: if uses_webgl_instance_data {
                wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Uint,
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                }
            } else {
                wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                }
            },
            count: None,
        };

        let instances = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("instances_layout"),
            entries: &[instance_data_entry],
        });

        // Path tiles read their curves and paints too. The texture transport
        // reads all three from the one instance texture.
        let path_tiles = if uses_webgl_instance_data {
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("path_tiles_layout"),
                entries: &[instance_data_entry],
            })
        } else {
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("path_tiles_layout"),
                entries: &[
                    instance_data_entry,
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        ..instance_data_entry
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 2,
                        ..instance_data_entry
                    },
                ],
            })
        };

        let texture = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("texture_layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        let surfaces = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("surfaces_layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: NonZeroU64::new(
                            std::mem::size_of::<SurfaceParams>() as u64
                        ),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        WgpuBindGroupLayouts {
            globals,
            instances,
            path_tiles,
            texture,
            surfaces,
        }
    }

    fn create_instance_texture(
        device: &wgpu::Device,
        requested_capacity: u64,
        max_texture_dimension: u32,
    ) -> (InstanceData, u64) {
        let texel_count = requested_capacity.div_ceil(INSTANCE_TEXTURE_TEXEL_SIZE);
        let width = texel_count.min(u64::from(max_texture_dimension)).max(1) as u32;
        let height = texel_count
            .div_ceil(u64::from(width))
            .min(u64::from(max_texture_dimension))
            .max(1) as u32;
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("instance_texture"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba32Uint,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let capacity = u64::from(width) * u64::from(height) * INSTANCE_TEXTURE_TEXEL_SIZE;
        (
            InstanceData::Texture {
                texture,
                view,
                width,
                height,
            },
            capacity,
        )
    }

    fn create_pipelines(
        device: &wgpu::Device,
        layouts: &WgpuBindGroupLayouts,
        surface_format: wgpu::TextureFormat,
        alpha_mode: wgpu::CompositeAlphaMode,
        dual_source_blending: bool,
        uses_webgl_instance_data: bool,
    ) -> WgpuPipelines {
        // Diagnostic guard: verify the device actually has
        // DUAL_SOURCE_BLENDING. We have a crash report (ZED-5G1) where a
        // feature mismatch caused a wgpu-hal abort, but we haven't
        // identified the code path that produces the mismatch. This
        // guard prevents the crash and logs more evidence.
        // Remove this check once:
        // a) We find and fix the root cause, or
        // b) There are no reports of this warning appearing for some time.
        let device_has_feature = device
            .features()
            .contains(wgpu::Features::DUAL_SOURCE_BLENDING);
        if dual_source_blending && !device_has_feature {
            log::error!(
                "BUG: dual_source_blending flag is true but device does not \
                 have DUAL_SOURCE_BLENDING enabled (device features: {:?}). \
                 Falling back to mono text rendering. Please report this at \
                 https://github.com/zed-industries/zed/issues",
                device.features(),
            );
        }
        let dual_source_blending =
            dual_source_blending && device_has_feature && !uses_webgl_instance_data;

        let shader_source = if uses_webgl_instance_data {
            WEBGL_SHADERS
        } else {
            STORAGE_BUFFER_SHADERS
        };
        let shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpui_shaders"),
            source: wgpu::ShaderSource::Wgsl(shader_source.into()),
        });

        let subpixel_shader_module = if dual_source_blending {
            Some(device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("gpui_subpixel_shaders"),
                source: wgpu::ShaderSource::Wgsl(SUBPIXEL_SHADERS.into()),
            }))
        } else {
            None
        };

        let premultiplied_alpha = alpha_mode == wgpu::CompositeAlphaMode::PreMultiplied;
        let blend_mode = if premultiplied_alpha {
            wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING
        } else {
            wgpu::BlendState::ALPHA_BLENDING
        };

        let color_target = wgpu::ColorTargetState {
            format: surface_format,
            blend: Some(blend_mode),
            write_mask: wgpu::ColorWrites::ALL,
        };

        let create_pipeline = |name: &str,
                               vs_entry: &str,
                               fs_entry: &str,
                               globals_layout: &wgpu::BindGroupLayout,
                               data_layout: &wgpu::BindGroupLayout,
                               texture_layout: Option<&wgpu::BindGroupLayout>,
                               topology: wgpu::PrimitiveTopology,
                               color_targets: &[Option<wgpu::ColorTargetState>],
                               depth_write_enabled: bool,
                               module: &wgpu::ShaderModule| {
            let mut bind_group_layouts = vec![Some(globals_layout), Some(data_layout)];
            bind_group_layouts.extend(texture_layout.map(Some));
            let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some(&format!("{name}_layout")),
                bind_group_layouts: &bind_group_layouts,
                immediate_size: 0,
            });

            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(name),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module,
                    entry_point: Some(vs_entry),
                    buffers: &[],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module,
                    entry_point: Some(fs_entry),
                    targets: color_targets,
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState {
                    topology,
                    strip_index_format: None,
                    front_face: wgpu::FrontFace::Ccw,
                    cull_mode: None,
                    polygon_mode: wgpu::PolygonMode::Fill,
                    unclipped_depth: false,
                    conservative: false,
                },
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: DEPTH_FORMAT,
                    depth_write_enabled: Some(depth_write_enabled),
                    depth_compare: Some(wgpu::CompareFunction::Greater),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                }),
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };

        let quads = create_pipeline(
            "quads",
            "vs_quad",
            "fs_quad",
            &layouts.globals,
            &layouts.instances,
            None,
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target.clone())],
            false,
            &shader_module,
        );

        let opaque_quads = create_pipeline(
            "opaque_quads",
            "vs_opaque_quad",
            "fs_opaque_quad",
            &layouts.globals,
            &layouts.instances,
            None,
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(wgpu::ColorTargetState {
                format: surface_format,
                blend: None,
                write_mask: wgpu::ColorWrites::ALL,
            })],
            true,
            &shader_module,
        );

        let shadows = create_pipeline(
            "shadows",
            "vs_shadow",
            "fs_shadow",
            &layouts.globals,
            &layouts.instances,
            None,
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target.clone())],
            false,
            &shader_module,
        );

        let path_tiles = create_pipeline(
            "path_tiles",
            "vs_path_tile",
            "fs_path_tile",
            &layouts.globals,
            &layouts.path_tiles,
            None,
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target.clone())],
            false,
            &shader_module,
        );

        let underlines = create_pipeline(
            "underlines",
            "vs_underline",
            "fs_underline",
            &layouts.globals,
            &layouts.instances,
            None,
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target.clone())],
            false,
            &shader_module,
        );

        let mono_sprites = create_pipeline(
            "mono_sprites",
            "vs_mono_sprite",
            "fs_mono_sprite",
            &layouts.globals,
            &layouts.instances,
            Some(&layouts.texture),
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target.clone())],
            false,
            &shader_module,
        );

        let subpixel_sprites = if let Some(subpixel_module) = &subpixel_shader_module {
            let subpixel_blend = wgpu::BlendState {
                color: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::Src1,
                    dst_factor: wgpu::BlendFactor::OneMinusSrc1,
                    operation: wgpu::BlendOperation::Add,
                },
                alpha: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                    operation: wgpu::BlendOperation::Add,
                },
            };

            Some(create_pipeline(
                "subpixel_sprites",
                "vs_subpixel_sprite",
                "fs_subpixel_sprite",
                &layouts.globals,
                &layouts.instances,
                Some(&layouts.texture),
                wgpu::PrimitiveTopology::TriangleStrip,
                &[Some(wgpu::ColorTargetState {
                    format: surface_format,
                    blend: Some(subpixel_blend),
                    write_mask: wgpu::ColorWrites::COLOR,
                })],
                false,
                subpixel_module,
            ))
        } else {
            None
        };

        let poly_sprites = create_pipeline(
            "poly_sprites",
            "vs_poly_sprite",
            "fs_poly_sprite",
            &layouts.globals,
            &layouts.instances,
            Some(&layouts.texture),
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target.clone())],
            false,
            &shader_module,
        );

        let surfaces = create_pipeline(
            "surfaces",
            "vs_surface",
            "fs_surface",
            &layouts.globals,
            &layouts.surfaces,
            None,
            wgpu::PrimitiveTopology::TriangleStrip,
            &[Some(color_target)],
            false,
            &shader_module,
        );

        WgpuPipelines {
            quads,
            opaque_quads,
            shadows,
            path_tiles,
            underlines,
            mono_sprites,
            subpixel_sprites,
            poly_sprites,
            surfaces,
            premultiplied_alpha,
        }
    }
}

impl WgpuRenderer {
    /// Records the new drawable size and reconfigures the surface when one is present.
    /// The size is kept even without GPU resources so that recovery restores it.
    pub fn update_drawable_size(&mut self, size: Size<DevicePixels>) {
        let width = size.width.0 as u32;
        let height = size.height.0 as u32;

        if width == self.surface_config.width && height == self.surface_config.height {
            return;
        }

        let clamped_width = width.min(self.max_texture_size);
        let clamped_height = height.min(self.max_texture_size);
        if clamped_width != width || clamped_height != height {
            warn!(
                "Requested surface size ({}, {}) exceeds maximum texture dimension {}. \
                 Clamping to ({}, {}). Window content may not fill the entire window.",
                width, height, self.max_texture_size, clamped_width, clamped_height
            );
        }
        self.surface_config.width = clamped_width.max(1);
        self.surface_config.height = clamped_height.max(1);

        if let RendererState::Ready { surface, core } = &self.state {
            surface.configure(&core.resources.device, &self.surface_config);
        }
    }

    pub fn set_subpixel_layout(&mut self, is_bgr: bool) {
        self.is_bgr = is_bgr;
        if let Some(core) = self.core_mut() {
            core.is_bgr = is_bgr;
        }
    }

    pub fn update_transparency(&mut self, transparent: bool) {
        let new_alpha_mode = if transparent {
            self.transparent_alpha_mode
        } else {
            self.opaque_alpha_mode
        };
        if new_alpha_mode == self.surface_config.alpha_mode {
            return;
        }
        self.surface_config.alpha_mode = new_alpha_mode;
        let format = self.surface_config.format;

        let Some(core) = self.core_mut() else {
            return;
        };
        core.rebuild_pipelines(format, new_alpha_mode);

        if let RendererState::Ready { surface, core } = &self.state {
            surface.configure(&core.resources.device, &self.surface_config);
        }
    }

    #[allow(dead_code)]
    pub fn viewport_size(&self) -> Size<DevicePixels> {
        Size {
            width: DevicePixels(self.surface_config.width as i32),
            height: DevicePixels(self.surface_config.height as i32),
        }
    }

    pub fn sprite_atlas(&self) -> &Arc<WgpuAtlas> {
        &self.atlas
    }

    pub fn supports_dual_source_blending(&self) -> bool {
        self.core().is_some_and(|core| core.dual_source_blending)
    }

    /// Returns `None` once GPU resources have been released by `destroy` or a pending
    /// device recovery.
    pub fn gpu_specs(&self) -> Option<GpuSpecs> {
        let adapter_info = &self.core()?.adapter_info;
        Some(GpuSpecs {
            is_software_emulated: adapter_info.device_type == wgpu::DeviceType::Cpu,
            device_name: adapter_info.name.clone(),
            driver_name: adapter_info.driver.clone(),
            driver_info: adapter_info.driver_info.clone(),
        })
    }

    pub fn max_texture_size(&self) -> u32 {
        self.max_texture_size
    }

    /// HERDR: replay the last scene without touching the presentation surface.
    #[cfg(all(not(target_family = "wasm"), feature = "render-to-image"))]
    pub fn render_to_image(&mut self, scene: &Scene) -> anyhow::Result<image::RgbaImage> {
        anyhow::ensure!(!self.device_lost(), "GPU device was lost");
        anyhow::ensure!(self.scene_valid, "GPU scene is waiting for a fresh frame");
        let mut observed = self.observed_error_generation;
        if let Some(error) = self.device_errors.observe_error(&mut observed) {
            anyhow::bail!("GPU error before screenshot: {error}");
        }
        let RendererState::Ready { core, .. } = &mut self.state else {
            anyhow::bail!("window renderer is unavailable");
        };
        let width = self.surface_config.width;
        let height = self.surface_config.height;
        anyhow::ensure!(width > 0 && height > 0, "window has no drawable size");
        let texture = core
            .resources
            .device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("window_screenshot"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: core.target_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        core.render_frame(
            scene,
            &view,
            Size {
                width: DevicePixels(width as i32),
                height: DevicePixels(height as i32),
            },
            wgpu::Color::TRANSPARENT,
        )?;
        let image = core.read_texture(&texture)?;
        anyhow::ensure!(!self.device_lost(), "GPU device was lost during screenshot");
        if let Some(error) = self.device_errors.observe_error(&mut observed) {
            anyhow::bail!("GPU error during screenshot: {error}");
        }
        Ok(image)
    }

    pub fn draw(&mut self, scene: &Scene) -> bool {
        #[cfg(target_family = "wasm")]
        if self.device_lost() {
            if matches!(self.state, RendererState::Ready { .. }) {
                log::error!(
                    "Browser graphics context was lost; rendering has stopped. Reload the page to recover."
                );
                self.unconfigure_surface();
            }
            return false;
        }

        // Bail out early if the surface has been unconfigured (e.g. during
        // Android background/rotation transitions).  Attempting to acquire
        // a texture from an unconfigured surface can block indefinitely on
        // some drivers (Adreno).
        let RendererState::Ready { surface, core } = &mut self.state else {
            return false;
        };

        if let Some(error) = self.last_surface_error.take().or_else(|| {
            self.device_errors
                .observe_error(&mut self.observed_error_generation)
        }) {
            // HERDR: the retained frame may not hold what was meant to be drawn.
            core.resources.forget_retained_frame();
            self.failed_frame_count += 1;
            log::error!(
                "GPU error during frame (failure {} of 10): {error}",
                self.failed_frame_count
            );

            // TBD. Does retrying more actually help?
            if self.failed_frame_count > 10 {
                panic!("Too many consecutive GPU errors. Last error: {error}");
            } else if self.failed_frame_count > 5 {
                self.atlas.clear();
                self.invalidate_scene();
                self.failed_frame_count = 0;
                return false;
            }
        } else {
            self.failed_frame_count = 0;
        }

        let diagnostics = render_diagnostics();
        let started_ns = if diagnostics.trace { monotonic_ns() } else { 0 };
        let started = timestamp();
        let frame = match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(frame) => frame,
            wgpu::CurrentSurfaceTexture::Suboptimal(frame) => {
                // Textures must be destroyed before the surface can be reconfigured.
                drop(frame);
                surface.configure(&core.resources.device, &self.surface_config);
                return false;
            }
            wgpu::CurrentSurfaceTexture::Lost | wgpu::CurrentSurfaceTexture::Outdated => {
                surface.configure(&core.resources.device, &self.surface_config);
                return false;
            }
            wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => {
                return false;
            }
            wgpu::CurrentSurfaceTexture::Validation => {
                self.last_surface_error = Some("Surface texture validation error".to_string());
                return false;
            }
        };

        // The acquired texture is the authority on frame dimensions; the surface
        // configuration is only a request.
        let size = Size {
            width: DevicePixels(frame.texture.width() as i32),
            height: DevicePixels(frame.texture.height() as i32),
        };
        let frame_view = frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());
        let acquired = timestamp();
        let rendered = if core.partial_redraw {
            core.render_frame_retained(scene, &frame_view, size, wgpu::Color::TRANSPARENT)
        } else {
            core.render_frame(scene, &frame_view, size, wgpu::Color::TRANSPARENT)
                .map(|submission| FrameReport {
                    submission,
                    partial: false,
                    full: true,
                    redrawn_pixels: size.width.0 as u64 * size.height.0 as u64,
                    rects: 0,
                    hash_micros: 0,
                })
        };
        let report = match rendered {
            Ok(report) => report,
            Err(error) => {
                log::error!("{error:#}");
                return false;
            }
        };
        let submitted = timestamp();
        if diagnostics.sync
            && let Err(error) = core.resources.device.poll(wgpu::PollType::Wait {
                submission_index: Some(report.submission.clone()),
                timeout: None,
            })
        {
            log::warn!("HERDR_RENDER_TRACE=sync could not wait for the frame: {error:?}");
        }
        let rasterized = timestamp();
        let inventory = if diagnostics.trace {
            scene_inventory(scene)
        } else {
            String::new()
        };

        self.scene_valid = true;
        core.resources.queue.present(frame);

        if diagnostics.trace {
            let presented = timestamp();
            // `acquire_us`, `submit_us`, `present_us`, `total_us`, `width` and `height` keep the
            // format of the earlier external timing patch, so its report script still reads it.
            eprintln!(
                "[HERDR_RENDER_TRACE] t_ns={started_ns} acquire_us={} submit_us={} raster_us={} \
                 present_us={} total_us={} width={} height={} partial={} full={} redraw_kpx={} \
                 rects={} hash_us={} {inventory}",
                micros_between(started, acquired),
                micros_between(acquired, submitted),
                micros_between(submitted, rasterized),
                micros_between(rasterized, presented),
                micros_between(started, presented),
                size.width.0,
                size.height.0,
                u8::from(report.partial),
                u8::from(report.full),
                report.redrawn_pixels / 1000,
                report.rects,
                report.hash_micros,
            );
        }
        true
    }
}

// HERDR: the window and headless tests share byte-for-byte identical readback.
#[cfg(all(
    not(target_family = "wasm"),
    any(
        test,
        feature = "bench-support",
        feature = "test-support",
        feature = "render-to-image"
    )
))]
impl WgpuRendererCore {
    fn read_texture(&self, texture: &wgpu::Texture) -> anyhow::Result<image::RgbaImage> {
        let width = texture.width();
        let height = texture.height();
        let bytes_per_row = width
            .checked_mul(4)
            .ok_or_else(|| anyhow::anyhow!("Headless render target row size overflowed"))?;
        let padded_bytes_per_row = bytes_per_row
            .checked_next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT)
            .ok_or_else(|| anyhow::anyhow!("Headless padded row size overflowed"))?;
        let buffer_size = u64::from(padded_bytes_per_row)
            .checked_mul(u64::from(height))
            .ok_or_else(|| anyhow::anyhow!("Headless readback buffer size overflowed"))?;
        anyhow::ensure!(
            buffer_size <= self.resources.device.limits().max_buffer_size,
            "Headless readback buffer size {buffer_size} exceeds maximum buffer size {}",
            self.resources.device.limits().max_buffer_size
        );
        let readback_buffer = self
            .resources
            .device
            .create_buffer(&wgpu::BufferDescriptor {
                label: Some("headless_readback_buffer"),
                size: buffer_size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
        let mut encoder =
            self.resources
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("headless_readback_encoder"),
                });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &readback_buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bytes_per_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        let submission = self
            .resources
            .queue
            .submit(std::iter::once(encoder.finish()));
        let (sender, receiver) = std::sync::mpsc::channel();
        readback_buffer
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |result| {
                if sender.send(result).is_err() {
                    log::error!("Headless readback receiver was dropped before mapping completed");
                }
            });
        self.resources
            .device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(submission),
                timeout: Some(std::time::Duration::from_secs(30)),
            })
            .map_err(|error| anyhow::anyhow!("Failed to wait for headless rendering: {error}"))?;
        // Another renderer can poll the shared device and take this callback.
        // Our submission finishing does not mean that thread has delivered it yet.
        receiver
            .recv_timeout(std::time::Duration::from_secs(30))
            .map_err(|error| anyhow::anyhow!("Failed to receive headless mapping result: {error}"))?
            .map_err(|error| anyhow::anyhow!("Failed to map headless readback buffer: {error}"))?;

        let mapped_data = readback_buffer.slice(..).get_mapped_range()?;
        let pixel_capacity = usize::try_from(u64::from(bytes_per_row) * u64::from(height))
            .map_err(|_| anyhow::anyhow!("Headless image size exceeds addressable memory"))?;
        let mut pixels = Vec::with_capacity(pixel_capacity);
        for row in mapped_data
            .chunks_exact(padded_bytes_per_row as usize)
            .take(height as usize)
        {
            pixels.extend_from_slice(&row[..bytes_per_row as usize]);
        }
        drop(mapped_data);
        readback_buffer.unmap();

        if matches!(
            self.target_format,
            wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb
        ) {
            for pixel in pixels.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
        }

        image::RgbaImage::from_raw(width, height, pixels)
            .ok_or_else(|| anyhow::anyhow!("Failed to create image from headless pixel data"))
    }
}

impl WgpuRendererCore {
    fn new(
        context: &WgpuContext,
        atlas: Arc<WgpuAtlas>,
        target_format: wgpu::TextureFormat,
        alpha_mode: wgpu::CompositeAlphaMode,
    ) -> Self {
        let device = Arc::clone(&context.device);
        let queue = Arc::clone(&context.queue);
        let rendering_params = RenderingParameters::new();
        let uses_webgl_instance_data = context.uses_webgl_instance_data();
        let dual_source_blending =
            context.supports_dual_source_blending() && !uses_webgl_instance_data;
        let bind_group_layouts = Self::create_bind_group_layouts(&device, uses_webgl_instance_data);
        let pipelines = Self::create_pipelines(
            &device,
            &bind_group_layouts,
            target_format,
            alpha_mode,
            dual_source_blending,
            uses_webgl_instance_data,
        );
        let atlas_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("atlas_sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let uniform_alignment = device.limits().min_uniform_buffer_offset_alignment as u64;
        let globals_size = std::mem::size_of::<GlobalParams>() as u64;
        let gamma_size = std::mem::size_of::<GammaParams>() as u64;
        let gamma_offset = globals_size.next_multiple_of(uniform_alignment);
        let globals_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("globals_buffer"),
            size: gamma_offset + gamma_size,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let (
            instance_data,
            instance_data_capacity,
            max_instance_data_size,
            instance_data_alignment,
        ) = if uses_webgl_instance_data {
            let max_texture_dimension = device.limits().max_texture_dimension_2d;
            let max_instance_data_size = (u64::from(max_texture_dimension).pow(2)
                * INSTANCE_TEXTURE_TEXEL_SIZE)
                .min(MAX_INSTANCE_BUFFER_SIZE);
            let initial_capacity = (2 * 1024 * 1024).min(max_instance_data_size);
            let (instance_data, capacity) =
                Self::create_instance_texture(&device, initial_capacity, max_texture_dimension);
            (
                instance_data,
                capacity,
                max_instance_data_size,
                INSTANCE_TEXTURE_TEXEL_SIZE,
            )
        } else {
            let max_buffer_size = device
                .limits()
                .max_buffer_size
                .min(device.limits().max_storage_buffer_binding_size)
                .min(MAX_INSTANCE_BUFFER_SIZE);
            let initial_capacity = (2 * 1024 * 1024).min(max_buffer_size);
            let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("instance_buffer"),
                size: initial_capacity,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            (
                InstanceData::Storage(buffer),
                initial_capacity,
                max_buffer_size,
                device.limits().min_storage_buffer_offset_alignment as u64,
            )
        };
        let globals_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("globals_bind_group"),
            layout: &bind_group_layouts.globals,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &globals_buffer,
                        offset: 0,
                        size: NonZeroU64::new(globals_size),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &globals_buffer,
                        offset: gamma_offset,
                        size: NonZeroU64::new(gamma_size),
                    }),
                },
            ],
        });
        let max_texture_size = device.limits().max_texture_dimension_2d;

        Self {
            resources: WgpuResources {
                device,
                queue,
                pipelines,
                bind_group_layouts,
                atlas_sampler,
                atlas_texture_bind_groups: FxHashMap::default(),
                globals_buffer,
                globals_bind_group,
                instance_data,
                retained_pipelines: None,
                retained_frame: None,
            },
            atlas,
            gamma_offset,
            instance_data_capacity,
            max_instance_data_size,
            instance_data_alignment,
            uses_webgl_instance_data,
            rendering_params,
            is_bgr: false,
            dual_source_blending,
            transient_attachments: context.supports_transient_attachments(),
            adapter_info: context.adapter.get_info(),
            depth_texture: None,
            target_format,
            max_texture_size,
            partial_redraw: partial_redraw_requested(&context.adapter.get_info()),
            frame_incomplete: Cell::new(false),
        }
    }

    fn resources(&self) -> &WgpuResources {
        &self.resources
    }

    fn rebuild_pipelines(
        &mut self,
        surface_format: wgpu::TextureFormat,
        alpha_mode: wgpu::CompositeAlphaMode,
    ) {
        // HERDR: the retained frame is drawn with these pipelines, so it takes their format.
        self.target_format = surface_format;
        self.resources.pipelines = Self::create_pipelines(
            &self.resources.device,
            &self.resources.bind_group_layouts,
            surface_format,
            alpha_mode,
            self.dual_source_blending,
            self.uses_webgl_instance_data,
        );
    }

    fn resources_mut(&mut self) -> &mut WgpuResources {
        &mut self.resources
    }

    fn render_frame(
        &mut self,
        scene: &Scene,
        target_view: &wgpu::TextureView,
        size: Size<DevicePixels>,
        clear_color: wgpu::Color,
    ) -> Result<wgpu::SubmissionIndex> {
        self.prepare_frame(size)?;
        self.record_frame(scene, target_view, size, clear_color, None, None)
            .inspect_err(|_| {
                // Queue writes are staged before encoding; flush them even if the frame fails.
                self.resources.queue.submit(std::iter::empty());
            })
    }

    /// HERDR: like `render_frame`, but draws into the retained frame, redrawing only the
    /// tiles whose primitives changed since the frame it holds, then copies it to
    /// `target_view`. See `damage.rs`.
    fn render_frame_retained(
        &mut self,
        scene: &Scene,
        target_view: &wgpu::TextureView,
        size: Size<DevicePixels>,
        clear_color: wgpu::Color,
    ) -> Result<FrameReport> {
        self.prepare_frame(size)?;
        self.ensure_retained_frame(size);

        let hash_start = timestamp();
        let tiles = TileHashes::of_scene(scene, size);
        let key = RetainedKey {
            premultiplied_alpha: self.resources.pipelines.premultiplied_alpha,
            clear_color: [
                clear_color.r.to_bits(),
                clear_color.g.to_bits(),
                clear_color.b.to_bits(),
                clear_color.a.to_bits(),
            ],
            is_bgr: self.is_bgr,
            // Read after `prepare_frame` flushed this frame's uploads.
            atlas_epoch: self.atlas.content_epoch(),
        };
        let retained = self
            .resources
            .retained_frame
            .as_mut()
            .context("retained frame was not created")?;
        let damage = match retained.contents.take() {
            Some(previous) if previous.key == key => tiles.damage_since(&previous.tiles),
            _ => Damage::Full,
        };
        let hash_micros = micros_between(hash_start, timestamp());
        let view = retained.view.clone();
        let blit_bind_group = retained.blit_bind_group.clone();

        let scissors = match &damage {
            Damage::Full => None,
            Damage::Nothing => Some(&[][..]),
            Damage::Rects(rects) => Some(&rects[..]),
        };
        self.frame_incomplete.set(false);
        let submission = self
            .record_frame(
                scene,
                &view,
                size,
                clear_color,
                scissors,
                Some((target_view, &blit_bind_group)),
            )
            .inspect_err(|_| {
                self.resources.queue.submit(std::iter::empty());
            })?;
        if !self.frame_incomplete.get()
            && let Some(retained) = self.resources.retained_frame.as_mut()
        {
            retained.contents = Some(RetainedContents { tiles, key });
        }
        Ok(FrameReport {
            submission,
            partial: true,
            full: damage == Damage::Full,
            redrawn_pixels: damage.area(size),
            rects: match &damage {
                Damage::Rects(rects) => rects.len(),
                Damage::Full | Damage::Nothing => 0,
            },
            hash_micros,
        })
    }

    /// Validates the target size, flushes atlas uploads and writes the gamma parameters.
    fn prepare_frame(&mut self, size: Size<DevicePixels>) -> Result<()> {
        anyhow::ensure!(
            size.width.0 > 0 && size.height.0 > 0,
            "invalid render target size: {size:?}"
        );
        anyhow::ensure!(
            size.width.0 as u32 <= self.max_texture_size
                && size.height.0 as u32 <= self.max_texture_size,
            "render target size {size:?} exceeds maximum texture dimension {}",
            self.max_texture_size
        );

        self.atlas.before_frame();

        let gamma_params = GammaParams {
            gamma_ratios: self.rendering_params.gamma_ratios,
            grayscale_enhanced_contrast: self.rendering_params.grayscale_enhanced_contrast,
            subpixel_enhanced_contrast: self.rendering_params.subpixel_enhanced_contrast,
            is_bgr: self.is_bgr as u32,
            _pad: 0,
        };
        self.resources.queue.write_buffer(
            &self.resources.globals_buffer,
            self.gamma_offset,
            bytemuck::bytes_of(&gamma_params),
        );
        Ok(())
    }

    /// HERDR: creates the partial redraw pipelines and a retained frame of `size`, both in
    /// the format the scene pipelines draw.
    fn ensure_retained_frame(&mut self, size: Size<DevicePixels>) {
        let device = Arc::clone(&self.resources.device);
        let format = self.target_format;
        if self
            .resources
            .retained_pipelines
            .as_ref()
            .is_some_and(|pipelines| pipelines.format != format)
        {
            self.resources.retained_pipelines = None;
        }
        let pipelines = self
            .resources
            .retained_pipelines
            .get_or_insert_with(|| Self::create_retained_pipelines(&device, format));
        if self
            .resources
            .retained_frame
            .as_ref()
            .is_some_and(|frame| frame.size == size && frame.format == format)
        {
            return;
        }
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("retained_frame"),
            size: wgpu::Extent3d {
                width: size.width.0 as u32,
                height: size.height.0 as u32,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let blit_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("retained_frame_bind_group"),
            layout: &pipelines.blit_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&view),
            }],
        });
        self.resources.retained_frame = Some(RetainedFrame {
            view,
            blit_bind_group,
            size,
            format,
            contents: None,
        });
    }

    fn create_retained_pipelines(
        device: &wgpu::Device,
        format: wgpu::TextureFormat,
    ) -> RetainedPipelines {
        let clear_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("retained_clear_shader"),
            source: wgpu::ShaderSource::Wgsl(RETAINED_CLEAR_SHADER.into()),
        });
        let blit_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("retained_blit_shader"),
            source: wgpu::ShaderSource::Wgsl(RETAINED_BLIT_SHADER.into()),
        });
        let blit_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("retained_blit_layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let pipeline = |name: &str,
                        layouts: &[Option<&wgpu::BindGroupLayout>],
                        module: &wgpu::ShaderModule,
                        fs_entry: &str,
                        blend: Option<wgpu::BlendState>,
                        depth_stencil: Option<wgpu::DepthStencilState>| {
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some(&format!("{name}_layout")),
                bind_group_layouts: layouts,
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(name),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module,
                    entry_point: Some("vs_fullscreen"),
                    buffers: &[],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module,
                    entry_point: Some(fs_entry),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        // The fragment shader returns 1.0; blending with the constant as source factor and
        // zero for the destination writes the blend constant, i.e. the clear color.
        let constant = wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::Constant,
            dst_factor: wgpu::BlendFactor::Zero,
            operation: wgpu::BlendOperation::Add,
        };
        RetainedPipelines {
            // Drawn in the main pass, so it declares the pass's depth attachment; it neither
            // tests nor writes depth (the pass clears depth everywhere).
            clear: pipeline(
                "retained_clear",
                &[],
                &clear_module,
                "fs_clear",
                Some(wgpu::BlendState {
                    color: constant,
                    alpha: constant,
                }),
                Some(wgpu::DepthStencilState {
                    format: DEPTH_FORMAT,
                    depth_write_enabled: Some(false),
                    depth_compare: Some(wgpu::CompareFunction::Always),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                }),
            ),
            blit: pipeline(
                "retained_blit",
                &[Some(&blit_layout)],
                &blit_module,
                "fs_blit",
                None,
                None,
            ),
            blit_layout,
            format,
        }
    }

    /// Draws `scene` into `frame_view`. With `scissors`, only those rectangles are cleared
    /// and redrawn and the rest of `frame_view` is kept (an empty list draws nothing). With
    /// `blit_to`, the finished frame is then copied to that target through the bind group.
    fn record_frame(
        &mut self,
        scene: &Scene,
        frame_view: &wgpu::TextureView,
        size: Size<DevicePixels>,
        clear_color: wgpu::Color,
        scissors: Option<&[DamageRect]>,
        blit_to: Option<(&wgpu::TextureView, &wgpu::BindGroup)>,
    ) -> Result<wgpu::SubmissionIndex> {
        let mut encoder =
            self.resources()
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("main_encoder"),
                });
        if scissors.is_none_or(|rects| !rects.is_empty()) {
            self.record_scene(scene, &mut encoder, frame_view, size, clear_color, scissors)?;
        }
        if let Some((target, bind_group)) = blit_to {
            let pipelines = self
                .resources()
                .retained_pipelines
                .as_ref()
                .context("retained frame pipelines were not created")?;
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("retained_blit_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                    depth_slice: None,
                })],
                depth_stencil_attachment: None,
                ..Default::default()
            });
            pass.set_pipeline(&pipelines.blit);
            pass.set_bind_group(0, bind_group, &[]);
            pass.draw(0..3, 0..1);
        }

        let submission = self
            .resources()
            .queue
            .submit(std::iter::once(encoder.finish()));
        Ok(submission)
    }

    fn record_scene(
        &mut self,
        scene: &Scene,
        encoder: &mut wgpu::CommandEncoder,
        frame_view: &wgpu::TextureView,
        size: Size<DevicePixels>,
        clear_color: wgpu::Color,
        scissors: Option<&[DamageRect]>,
    ) -> Result<()> {
        let skip = &render_diagnostics().skip;
        let mut instance_offset = 0;
        let instance_bindings = self
            .write_instances(scene, &mut instance_offset)
            .with_context(|| {
                format!(
                    "scene too large: {} paths, {} shadows, {} quads, {} underlines, {} monochrome sprites, {} subpixel sprites, {} polychrome sprites",
                    scene.paths.len(),
                    scene.shadows.len(),
                    scene.quads.len(),
                    scene.underlines.len(),
                    scene.monochrome_sprites.len(),
                    scene.subpixel_sprites.len(),
                    scene.polychrome_sprites.len(),
                )
            })?;
        let depth_scale = quad_depth_scale(scene.quads.len());
        let globals = GlobalParams {
            viewport_size: [size.width.0 as f32, size.height.0 as f32],
            path_paint_base: instance_bindings.path_tiles.paint_base,
            path_curve_base: instance_bindings.path_tiles.curve_base,
            depth_scale,
            quad_count: scene.quads.len() as u32,
            premultiplied_alpha: self.resources().pipelines.premultiplied_alpha as u32,
            pad: 0,
        };
        self.resources().queue.write_buffer(
            &self.resources().globals_buffer,
            0,
            bytemuck::bytes_of(&globals),
        );
        self.prepare_texture_bind_groups(scene);
        self.ensure_depth_texture(size);
        let depth_view = &self
            .depth_texture
            .as_ref()
            .context("depth texture missing")?
            .view;
        // Quads are written first, so their instance indices are their
        // indices in `scene.quads` on both transports, which the quad depths
        // rely on.
        debug_assert_eq!(instance_bindings.quads.first_instance, 0);

        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("main_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: frame_view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        // HERDR: a partial redraw keeps the pixels outside its rectangles.
                        load: if scissors.is_some() {
                            wgpu::LoadOp::Load
                        } else {
                            wgpu::LoadOp::Clear(clear_color)
                        },
                        store: wgpu::StoreOp::Store,
                    },
                    depth_slice: None,
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.0),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });

            if let Some(rects) = scissors {
                // HERDR: clear just the damaged rectangles; see `create_retained_pipelines`.
                // Every primitive that reaches a rectangle is then drawn through it with the
                // depth it has in a full frame (draws keep their instance indices), so the
                // rectangles come out as a full redraw would draw them.
                let pipelines = self
                    .resources()
                    .retained_pipelines
                    .as_ref()
                    .context("retained frame pipelines were not created")?;
                pass.set_pipeline(&pipelines.clear);
                pass.set_blend_constant(clear_color);
                draw_scissored(&mut pass, Some(rects), |pass| pass.draw(0..3, 0..1));
            }
            pass.set_bind_group(0, &self.resources().globals_bind_group, &[]);

            if !skip.quads {
                // The opaque pass draws front to back: instance `i` is quad `count - 1 - i`.
                let count = scene.quads.len();
                self.draw_instances(
                    &instance_bindings.quads,
                    &self.resources().pipelines.opaque_quads,
                    &Draws::new(&scene.quads, 0..count, scissors, damage::quad_area)
                        .mirrored(count as u32),
                    &mut pass,
                );
            }

            let viewport_width = size.width.0 as f32;
            let viewport_height = size.height.0 as f32;
            let mut quad_cursor: u32 = 0;
            let mut path_tile_cursor = 0;
            for batch in scene.batches() {
                // Quad shaders assign each quad its own depth.
                // In every other batch type, the depth is fixed to the position of the quad cursor.
                let (minimum_depth, maximum_depth) = if matches!(&batch, PrimitiveBatch::Quads(_)) {
                    (0.0, 1.0)
                } else {
                    let depth = quad_depth(quad_cursor, depth_scale);
                    (depth, depth)
                };
                pass.set_viewport(
                    0.0,
                    0.0,
                    viewport_width,
                    viewport_height,
                    minimum_depth,
                    maximum_depth,
                );

                match batch {
                    PrimitiveBatch::Quads(range) => {
                        quad_cursor += range.len() as u32;
                        if !skip.quads {
                            self.draw_instances(
                                &instance_bindings.quads,
                                &self.resources().pipelines.quads,
                                &Draws::new(&scene.quads, range, scissors, damage::quad_area),
                                &mut pass,
                            )
                        }
                    }
                    PrimitiveBatch::Shadows(_) if skip.shadows => {}
                    PrimitiveBatch::Shadows(range) => self.draw_instances(
                        &instance_bindings.shadows,
                        &self.resources().pipelines.shadows,
                        &Draws::new(&scene.shadows, range, scissors, damage::shadow_area),
                        &mut pass,
                    ),
                    PrimitiveBatch::Paths(range) => {
                        let tiles_start = path_tile_cursor;
                        path_tile_cursor += scene.paths[range.clone()]
                            .iter()
                            .map(PaintedPath::tile_count)
                            .sum::<usize>();
                        if !skip.paths {
                            self.draw_instances(
                                &instance_bindings.path_tiles.tiles,
                                &self.resources().pipelines.path_tiles,
                                &Draws::paths(
                                    &scene.paths[range],
                                    tiles_start..path_tile_cursor,
                                    scissors,
                                ),
                                &mut pass,
                            )
                        }
                    }
                    PrimitiveBatch::Underlines(_) if skip.underlines => {}
                    PrimitiveBatch::Underlines(range) => self.draw_instances(
                        &instance_bindings.underlines,
                        &self.resources().pipelines.underlines,
                        &Draws::new(&scene.underlines, range, scissors, damage::underline_area),
                        &mut pass,
                    ),
                    PrimitiveBatch::MonochromeSprites { .. } if skip.monochrome => {}
                    PrimitiveBatch::MonochromeSprites { texture_id, range } => {
                        self.draw_sprites(
                            &instance_bindings.monochrome_sprites,
                            texture_id,
                            &self.resources().pipelines.mono_sprites,
                            &Draws::new(
                                &scene.monochrome_sprites,
                                range,
                                scissors,
                                damage::monochrome_area,
                            ),
                            &mut pass,
                        )?;
                    }
                    PrimitiveBatch::SubpixelSprites { .. } if skip.subpixel => {}
                    PrimitiveBatch::SubpixelSprites { texture_id, range } => {
                        let resources = self.resources();
                        self.draw_sprites(
                            &instance_bindings.subpixel_sprites,
                            texture_id,
                            resources
                                .pipelines
                                .subpixel_sprites
                                .as_ref()
                                .unwrap_or(&resources.pipelines.mono_sprites),
                            &Draws::new(
                                &scene.subpixel_sprites,
                                range,
                                scissors,
                                damage::subpixel_area,
                            ),
                            &mut pass,
                        )?;
                    }
                    PrimitiveBatch::PolychromeSprites { .. } if skip.polychrome => {}
                    PrimitiveBatch::PolychromeSprites { texture_id, range } => {
                        self.draw_sprites(
                            &instance_bindings.polychrome_sprites,
                            texture_id,
                            &self.resources().pipelines.poly_sprites,
                            &Draws::new(
                                &scene.polychrome_sprites,
                                range,
                                scissors,
                                damage::polychrome_area,
                            ),
                            &mut pass,
                        )?;
                    }
                    // Surfaces are macOS-only for video playback and are not
                    // implemented by the WGPU renderer.
                    PrimitiveBatch::Surfaces(_surfaces) => {}
                    // Native views are only composited by the Metal renderer.
                    PrimitiveBatch::NativeViews(_) => {}
                }
            }
        }
        Ok(())
    }

    fn ensure_depth_texture(&mut self, size: Size<DevicePixels>) {
        let width = size.width.0 as u32;
        let height = size.height.0 as u32;
        if let Some(depth_texture) = &self.depth_texture
            && depth_texture.texture.width() == width
            && depth_texture.texture.height() == height
        {
            return;
        }
        let usage = if self.transient_attachments {
            wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TRANSIENT_ATTACHMENT
        } else {
            wgpu::TextureUsages::RENDER_ATTACHMENT
        };
        let texture = self
            .resources()
            .device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("depth_texture"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: DEPTH_FORMAT,
                usage,
                view_formats: &[],
            });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        self.depth_texture = Some(DepthTexture { texture, view });
    }

    fn write_instances(
        &mut self,
        scene: &Scene,
        instance_offset: &mut u64,
    ) -> Result<InstanceBindings> {
        Ok(InstanceBindings {
            quads: self.write_instance_binding(
                "quads_bind_group",
                instance_offset,
                &scene.quads,
            )?,
            shadows: self.write_instance_binding(
                "shadows_bind_group",
                instance_offset,
                &scene.shadows,
            )?,
            path_tiles: self.write_path_tiles(scene, instance_offset)?,
            underlines: self.write_instance_binding(
                "underlines_bind_group",
                instance_offset,
                &scene.underlines,
            )?,
            monochrome_sprites: self.write_instance_binding(
                "monochrome_sprites_bind_group",
                instance_offset,
                &scene.monochrome_sprites,
            )?,
            subpixel_sprites: self.write_instance_binding(
                "subpixel_sprites_bind_group",
                instance_offset,
                &scene.subpixel_sprites,
            )?,
            polychrome_sprites: self.write_instance_binding(
                "polychrome_sprites_bind_group",
                instance_offset,
                &scene.polychrome_sprites,
            )?,
        })
    }

    fn create_texture_bind_group(
        &self,
        label: &str,
        texture_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        let resources = self.resources();
        resources
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(label),
                layout: &resources.bind_group_layouts.texture,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(texture_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&resources.atlas_sampler),
                    },
                ],
            })
    }

    fn prepare_texture_bind_groups(&mut self, scene: &Scene) {
        let mut texture_ids = SmallVec::<[AtlasTextureId; 8]>::new();
        for batch in scene.batches() {
            let texture_id = match batch {
                PrimitiveBatch::MonochromeSprites { texture_id, .. }
                | PrimitiveBatch::SubpixelSprites { texture_id, .. }
                | PrimitiveBatch::PolychromeSprites { texture_id, .. } => texture_id,
                _ => continue,
            };
            if !texture_ids.contains(&texture_id) {
                texture_ids.push(texture_id);
            }
        }

        self.resources_mut()
            .atlas_texture_bind_groups
            .retain(|texture_id, _| texture_ids.contains(texture_id));

        for texture_id in texture_ids {
            let Some(texture_info) = self.atlas.get_texture_info(texture_id) else {
                self.resources_mut()
                    .atlas_texture_bind_groups
                    .remove(&texture_id);
                continue;
            };
            let is_current = self
                .resources()
                .atlas_texture_bind_groups
                .get(&texture_id)
                .is_some_and(|cached| cached.texture_generation == texture_info.generation);
            if is_current {
                continue;
            }

            let bind_group =
                self.create_texture_bind_group("atlas_texture_bind_group", &texture_info.view);
            self.resources_mut().atlas_texture_bind_groups.insert(
                texture_id,
                CachedTextureBindGroup {
                    texture_generation: texture_info.generation,
                    bind_group,
                },
            );
        }
    }

    fn draw_instances(
        &self,
        instances: &InstanceBinding,
        pipeline: &wgpu::RenderPipeline,
        draws: &Draws,
        pass: &mut wgpu::RenderPass<'_>,
    ) {
        if draws.is_empty() {
            return;
        }
        pass.set_pipeline(pipeline);
        pass.set_bind_group(1, &instances.bind_group, &[]);
        draws.draw(pass, instances.first_instance);
    }

    fn draw_sprites(
        &self,
        sprite_instances: &InstanceBinding,
        texture_id: AtlasTextureId,
        pipeline: &wgpu::RenderPipeline,
        draws: &Draws,
        pass: &mut wgpu::RenderPass<'_>,
    ) -> Result<()> {
        if draws.is_empty() {
            return Ok(());
        }
        let resources = self.resources();
        // The atlas has released this texture; the batch belongs to a stale
        // paint that will be replaced once its view re-renders.
        let Some(texture) = resources.atlas_texture_bind_groups.get(&texture_id) else {
            // HERDR: the retained frame now lacks these sprites; redraw it all next frame.
            self.frame_incomplete.set(true);
            return Ok(());
        };
        pass.set_pipeline(pipeline);
        pass.set_bind_group(1, &sprite_instances.bind_group, &[]);
        pass.set_bind_group(2, &texture.bind_group, &[]);
        draws.draw(pass, sprite_instances.first_instance);
        Ok(())
    }

    unsafe fn instance_bytes<T>(instances: &[T]) -> &[u8] {
        unsafe {
            std::slice::from_raw_parts(
                instances.as_ptr() as *const u8,
                std::mem::size_of_val(instances),
            )
        }
    }

    /// The alignment of an allocation of `byte_len` bytes of `stride`-sized
    /// records, and the bytes it takes up from that aligned offset.
    fn instance_allocation_layout(&self, stride: u64, byte_len: u64) -> (u64, u64) {
        // wgpu rejects zero-sized bindings, so empty primitive arrays still
        // reserve the 16-byte minimum.
        let size = byte_len.max(16);
        if self.uses_webgl_instance_data {
            // The texture transport has no binding offset: the shader indexes
            // the instance texture absolutely, so each allocation must start on
            // a whole instance (a stride multiple) and a whole texel, and must
            // end on a texel boundary so the zero padding of its final partial
            // texel cannot overlap the next allocation.
            (
                least_common_multiple(self.instance_data_alignment, stride),
                size.next_multiple_of(INSTANCE_TEXTURE_TEXEL_SIZE),
            )
        } else {
            (self.instance_data_alignment.max(1), size)
        }
    }

    /// The most space `instances` can take up, including alignment padding.
    fn instance_allocation_bound<T>(&self, instances: &[T]) -> u64 {
        let stride = (std::mem::size_of::<T>() as u64).max(1);
        let (alignment, allocation_size) =
            self.instance_allocation_layout(stride, std::mem::size_of_val(instances) as u64);
        alignment + allocation_size
    }

    /// Grows the instance data up front if `size` more bytes won't fit, so the
    /// allocations that follow land in the same buffer or texture.
    fn reserve_instance_data(&mut self, instance_offset: &mut u64, size: u64) -> Result<()> {
        if *instance_offset + size > self.instance_data_capacity {
            self.grow_instance_data(size)?;
            *instance_offset = 0;
        }
        Ok(())
    }

    fn write_instance_data<T>(
        &mut self,
        instance_offset: &mut u64,
        instances: &[T],
    ) -> Result<InstanceAllocation> {
        let data = unsafe { Self::instance_bytes(instances) };
        let stride = (std::mem::size_of::<T>() as u64).max(1);
        let (alignment, allocation_size) =
            self.instance_allocation_layout(stride, data.len() as u64);
        let mut offset = (*instance_offset).next_multiple_of(alignment);
        if offset + allocation_size > self.instance_data_capacity {
            self.grow_instance_data(allocation_size)?;
            offset = 0;
        }
        *instance_offset = offset + allocation_size;

        let first_instance = if self.uses_webgl_instance_data {
            u32::try_from(offset / stride).context("instance index exceeds u32 range")?
        } else {
            0
        };

        let resources = self.resources();
        if !data.is_empty() {
            match &resources.instance_data {
                InstanceData::Storage(buffer) => resources.queue.write_buffer(buffer, offset, data),
                InstanceData::Texture { .. } => {
                    Self::write_instance_texture(resources, offset, data)
                }
            }
        }
        Ok(InstanceAllocation {
            offset,
            size: (data.len() as u64).max(16),
            first_instance,
        })
    }

    fn instance_binding_resource(
        &self,
        allocation: &InstanceAllocation,
    ) -> wgpu::BindingResource<'_> {
        match &self.resources().instance_data {
            InstanceData::Storage(buffer) => wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                buffer,
                offset: allocation.offset,
                size: NonZeroU64::new(allocation.size),
            }),
            InstanceData::Texture { view, .. } => wgpu::BindingResource::TextureView(view),
        }
    }

    fn write_instance_binding<T>(
        &mut self,
        label: &str,
        instance_offset: &mut u64,
        instances: &[T],
    ) -> Result<InstanceBinding> {
        let allocation = self.write_instance_data(instance_offset, instances)?;
        let resources = self.resources();
        let bind_group = resources
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(label),
                layout: &resources.bind_group_layouts.instances,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.instance_binding_resource(&allocation),
                }],
            });
        Ok(InstanceBinding {
            bind_group,
            first_instance: allocation.first_instance,
        })
    }

    fn write_path_tiles(
        &mut self,
        scene: &Scene,
        instance_offset: &mut u64,
    ) -> Result<PathTileBinding> {
        let mut paint_data = Vec::with_capacity(scene.paths.len());
        let mut curve_data = Vec::new();
        let mut tile_data = Vec::new();
        for path in &scene.paths {
            path.append_to(&mut paint_data, &mut curve_data, &mut tile_data);
        }

        // All three arrays are bound together, so they must not be split by a
        // grow partway through.
        let reserved = self.instance_allocation_bound(&paint_data)
            + self.instance_allocation_bound(&curve_data)
            + self.instance_allocation_bound(&tile_data);
        self.reserve_instance_data(instance_offset, reserved)?;

        let paints = self.write_instance_data(instance_offset, &paint_data)?;
        let curves = self.write_instance_data(instance_offset, &curve_data)?;
        let tiles = self.write_instance_data(instance_offset, &tile_data)?;

        let resources = self.resources();
        let bind_group = if self.uses_webgl_instance_data {
            resources
                .device
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("path_tiles_bind_group"),
                    layout: &resources.bind_group_layouts.path_tiles,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: self.instance_binding_resource(&tiles),
                    }],
                })
        } else {
            resources
                .device
                .create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("path_tiles_bind_group"),
                    layout: &resources.bind_group_layouts.path_tiles,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: self.instance_binding_resource(&tiles),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: self.instance_binding_resource(&curves),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: self.instance_binding_resource(&paints),
                        },
                    ],
                })
        };
        Ok(PathTileBinding {
            tiles: InstanceBinding {
                bind_group,
                first_instance: tiles.first_instance,
            },
            paint_base: paints.first_instance,
            curve_base: curves.first_instance,
        })
    }

    fn write_instance_texture(resources: &WgpuResources, offset: u64, data: &[u8]) {
        let InstanceData::Texture {
            texture,
            width,
            height,
            ..
        } = &resources.instance_data
        else {
            return;
        };
        let mut byte_offset = 0usize;
        let mut texel_offset = offset / INSTANCE_TEXTURE_TEXEL_SIZE;
        while byte_offset < data.len() {
            let x = (texel_offset % u64::from(*width)) as u32;
            let y = (texel_offset / u64::from(*width)) as u32;
            if y >= *height {
                // The capacity check in write_instance_binding should make this
                // unreachable. Truncating silently would leave stale bytes in the
                // texture and draw garbage for the remaining instances.
                debug_assert!(
                    false,
                    "instance texture write out of bounds: row {y} >= height {}",
                    *height
                );
                log::error!(
                    "instance texture write out of bounds; dropping {} bytes of instance data",
                    data.len() - byte_offset
                );
                return;
            }
            let available_texels = u64::from(*width - x);
            let remaining_bytes = data.len() - byte_offset;
            let complete_texels = remaining_bytes as u64 / INSTANCE_TEXTURE_TEXEL_SIZE;
            let texels = complete_texels.min(available_texels);
            if texels > 0 {
                let byte_count = (texels * INSTANCE_TEXTURE_TEXEL_SIZE) as usize;
                resources.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d { x, y, z: 0 },
                        aspect: wgpu::TextureAspect::All,
                    },
                    &data[byte_offset..byte_offset + byte_count],
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(byte_count as u32),
                        rows_per_image: None,
                    },
                    wgpu::Extent3d {
                        width: texels as u32,
                        height: 1,
                        depth_or_array_layers: 1,
                    },
                );
                byte_offset += byte_count;
                texel_offset += texels;
                continue;
            }

            let mut final_texel = [0; INSTANCE_TEXTURE_TEXEL_SIZE as usize];
            final_texel[..remaining_bytes].copy_from_slice(&data[byte_offset..]);
            resources.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d { x, y, z: 0 },
                    aspect: wgpu::TextureAspect::All,
                },
                &final_texel,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(INSTANCE_TEXTURE_TEXEL_SIZE as u32),
                    rows_per_image: None,
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
            break;
        }
    }

    fn grow_instance_data(&mut self, required: u64) -> Result<()> {
        let capacity = (self.instance_data_capacity * 2)
            .max(required.next_power_of_two())
            .min(self.max_instance_data_size);
        anyhow::ensure!(
            capacity >= required,
            "instance data needs {required} bytes, above the maximum of {}",
            self.max_instance_data_size
        );
        anyhow::ensure!(
            capacity > self.instance_data_capacity,
            "frame instance data exceeds the {}-byte maximum",
            self.max_instance_data_size
        );
        log::debug!(
            "instance data grown from {} to {capacity}",
            self.instance_data_capacity
        );
        // Bind groups created earlier in the frame keep the previous buffer or
        // texture alive, so allocations written before the grow remain valid;
        // only subsequent writes land in the new allocation.
        let uses_webgl_instance_data = self.uses_webgl_instance_data;
        let resources = self.resources_mut();
        if uses_webgl_instance_data {
            let max_texture_dimension = resources.device.limits().max_texture_dimension_2d;
            let (instance_data, actual_capacity) =
                Self::create_instance_texture(&resources.device, capacity, max_texture_dimension);
            resources.instance_data = instance_data;
            self.instance_data_capacity = actual_capacity;
        } else {
            resources.instance_data =
                InstanceData::Storage(resources.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("instance_buffer"),
                    size: capacity,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }));
            self.instance_data_capacity = capacity;
        }
        Ok(())
    }
}

impl WgpuRenderer {
    /// Mark the surface as unconfigured so rendering is skipped until a new
    /// surface is provided via [`replace_surface`](Self::replace_surface).
    ///
    /// This does **not** drop the renderer — the device, queue, atlas, and
    /// pipelines stay alive.  Use this when the native window is destroyed
    /// (e.g. Android `TerminateWindow`) but you intend to re-create the
    /// surface later without losing cached atlas textures.
    pub fn unconfigure_surface(&mut self) {
        self.state = match std::mem::replace(&mut self.state, RendererState::Released) {
            RendererState::Ready { core, surface } => {
                drop(surface);
                RendererState::Unconfigured { core }
            }
            state @ (RendererState::Unconfigured { .. } | RendererState::Released) => state,
        };
    }

    /// Replace the wgpu surface with a new one (e.g. after Android destroys
    /// and recreates the native window).  Keeps the device, queue, atlas, and
    /// all pipelines intact so cached `AtlasTextureId`s remain valid.
    ///
    /// The `instance` **must** be the same [`wgpu::Instance`] that was used to
    /// create the adapter and device (i.e. from the [`WgpuContext`]).  Using a
    /// different instance will cause a "Device does not exist" panic because
    /// the wgpu device is bound to its originating instance.
    #[cfg(not(target_family = "wasm"))]
    pub fn replace_surface<W: HasWindowHandle>(
        &mut self,
        window: &W,
        config: WgpuSurfaceConfig,
        instance: &wgpu::Instance,
    ) -> anyhow::Result<()> {
        let window_handle = window
            .window_handle()
            .map_err(|e| anyhow::anyhow!("Failed to get window handle: {e}"))?;

        let surface = create_surface(instance, window_handle.as_raw())?;

        let width = (config.size.width.0 as u32).max(1);
        let height = (config.size.height.0 as u32).max(1);

        let alpha_mode = if config.transparent {
            self.transparent_alpha_mode
        } else {
            self.opaque_alpha_mode
        };
        let alpha_mode_changed = alpha_mode != self.surface_config.alpha_mode;

        self.surface_config.width = width;
        self.surface_config.height = height;
        self.surface_config.alpha_mode = alpha_mode;
        if let Some(mode) = config.preferred_present_mode {
            self.surface_config.present_mode = mode;
        }

        let mut core = match std::mem::replace(&mut self.state, RendererState::Released) {
            RendererState::Ready {
                core,
                surface: old_surface,
            } => {
                drop(old_surface);
                core
            }
            RendererState::Unconfigured { core } => core,
            RendererState::Released => {
                anyhow::bail!("Cannot replace the surface: GPU resources have been released")
            }
        };
        if alpha_mode_changed {
            core.rebuild_pipelines(self.surface_config.format, alpha_mode);
        }
        surface.configure(&core.resources.device, &self.surface_config);
        self.state = RendererState::Ready { surface, core };

        Ok(())
    }

    pub fn destroy(&mut self) {
        // Release surface-bound GPU resources eagerly so the underlying native
        // window can be destroyed before the renderer itself is dropped.
        self.state = RendererState::Released;
    }

    /// Returns true if the GPU device was lost and recovery is needed.
    pub fn device_lost(&self) -> bool {
        self.device_errors.device_lost()
    }

    /// Returns true if a redraw is needed because GPU state was cleared.
    /// Calling this method clears the flag.
    pub fn needs_redraw(&mut self) -> bool {
        std::mem::take(&mut self.needs_redraw)
    }

    /// Recovers from a lost GPU device by recreating the renderer with a new context.
    ///
    /// Call this after detecting `device_lost()` returns true.
    ///
    /// This method coordinates recovery across multiple windows:
    /// - The first window to call this will recreate the shared context
    /// - Subsequent windows will adopt the already-recovered context
    #[cfg(not(target_family = "wasm"))]
    pub fn recover<W>(&mut self, window: &W) -> anyhow::Result<()>
    where
        W: HasWindowHandle + HasDisplayHandle + std::fmt::Debug + Send + Sync + Clone + 'static,
    {
        let gpu_context = self.context.as_ref().expect("recover requires gpu_context");

        // Check if another window already recovered the context
        let needs_new_context = gpu_context
            .borrow()
            .as_ref()
            .is_none_or(|ctx| ctx.device_lost());

        let window_handle = window
            .window_handle()
            .map_err(|e| anyhow::anyhow!("Failed to get window handle: {e}"))?;

        let config = WgpuSurfaceConfig {
            size: gpui::Size {
                width: gpui::DevicePixels(self.surface_config.width as i32),
                height: gpui::DevicePixels(self.surface_config.height as i32),
            },
            transparent: self.surface_config.alpha_mode != wgpu::CompositeAlphaMode::Opaque,
            preferred_present_mode: Some(self.surface_config.present_mode),
        };

        let surface = if needs_new_context {
            log::warn!("GPU device lost, recreating context...");

            // Drop old resources to release Arc<Device>/Arc<Queue> and GPU resources
            self.state = RendererState::Released;
            *gpu_context.borrow_mut() = None;

            // Wait briefly for the GPU driver to stabilize, then try to
            // recreate the context without software renderers. If this fails
            // the caller should request another frame and retry — the real GPU
            // may need more time to come back (e.g. after suspend/resume).
            std::thread::sleep(std::time::Duration::from_millis(350));

            let instance = WgpuContext::instance(Some(Box::new(window.clone())));
            let surface = create_surface(&instance, window_handle.as_raw())?;
            let new_context = WgpuContext::new_rejecting_software(
                instance,
                &surface,
                &config,
                self.compositor_gpu,
            )?;
            *gpu_context.borrow_mut() = Some(new_context);
            surface
        } else {
            let ctx_ref = gpu_context.borrow();
            let instance = &ctx_ref.as_ref().unwrap().instance;
            create_surface(instance, window_handle.as_raw())?
        };

        let gpu_context = Rc::clone(gpu_context);
        let ctx_ref = gpu_context.borrow();
        let context = ctx_ref.as_ref().expect("context should exist");

        self.state = RendererState::Released;
        self.atlas.handle_device_lost(context);

        let is_bgr = self.is_bgr;
        *self = Self::new_internal(
            Some(gpu_context.clone()),
            context,
            surface,
            config,
            needs_new_context,
            self.compositor_gpu,
            self.atlas.clone(),
        )?;
        self.set_subpixel_layout(is_bgr);
        self.invalidate_scene();

        log::info!("GPU recovery complete");
        Ok(())
    }
}

#[cfg(all(
    not(target_family = "wasm"),
    any(test, feature = "bench-support", feature = "test-support")
))]
struct HeadlessRenderTarget {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
}

#[cfg(all(
    not(target_family = "wasm"),
    any(test, feature = "bench-support", feature = "test-support")
))]
impl HeadlessRenderTarget {
    fn size(&self) -> Size<DevicePixels> {
        Size {
            width: DevicePixels(self.texture.width() as i32),
            height: DevicePixels(self.texture.height() as i32),
        }
    }
}

#[cfg(all(
    not(target_family = "wasm"),
    any(test, feature = "bench-support", feature = "test-support")
))]
pub struct WgpuHeadlessRenderer {
    context: WgpuContext,
    core: WgpuRendererCore,
    render_target: Option<HeadlessRenderTarget>,
    observed_error_generation: u64,
}

#[cfg(all(
    not(target_family = "wasm"),
    any(test, feature = "bench-support", feature = "test-support")
))]
impl WgpuHeadlessRenderer {
    pub fn new() -> anyhow::Result<Self> {
        let (context, target_format) = WgpuContext::new_headless()?;
        // The device may be shared with earlier renderers; observe only errors raised from
        // here on, including any while this renderer builds its pipelines.
        let observed_error_generation = context.errors().current_generation();
        let atlas = Arc::new(WgpuAtlas::from_context(&context));
        let core = WgpuRendererCore::new(
            &context,
            atlas,
            target_format,
            wgpu::CompositeAlphaMode::Opaque,
        );

        Ok(Self {
            context,
            core,
            render_target: None,
            observed_error_generation,
        })
    }

    fn ensure_render_target(&mut self, size: Size<DevicePixels>) -> anyhow::Result<()> {
        anyhow::ensure!(
            size.width.0 > 0 && size.height.0 > 0,
            "invalid headless render target size: {size:?}"
        );
        anyhow::ensure!(
            size.width.0 as u32 <= self.core.max_texture_size
                && size.height.0 as u32 <= self.core.max_texture_size,
            "headless render target size {size:?} exceeds maximum texture dimension {}",
            self.core.max_texture_size
        );
        if self
            .render_target
            .as_ref()
            .is_some_and(|target| target.size() == size)
        {
            return Ok(());
        }

        let texture = self
            .core
            .resources
            .device
            .create_texture(&wgpu::TextureDescriptor {
                label: Some("headless_render_target"),
                size: wgpu::Extent3d {
                    width: size.width.0 as u32,
                    height: size.height.0 as u32,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: self.core.target_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
                view_formats: &[],
            });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        self.render_target = Some(HeadlessRenderTarget { texture, view });
        Ok(())
    }

    fn check_gpu_errors(&mut self) -> anyhow::Result<()> {
        anyhow::ensure!(
            !self.context.device_lost(),
            "GPU device was lost during headless rendering"
        );
        if let Some(error) = self
            .context
            .errors()
            .observe_error(&mut self.observed_error_generation)
        {
            anyhow::bail!("GPU error during headless rendering: {error}");
        }
        Ok(())
    }

    fn render(&mut self, scene: &Scene, size: Size<DevicePixels>) -> anyhow::Result<()> {
        self.check_gpu_errors()?;
        self.ensure_render_target(size)?;
        let view = self
            .render_target
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Headless render target was not created"))?
            .view
            .clone();
        self.core
            .render_frame(scene, &view, size, wgpu::Color::BLACK)?;
        Ok(())
    }

    /// HERDR: renders like a window with partial redraw on: only what changed since the
    /// previous call is redrawn into the retained frame, which is then copied to the target.
    pub fn render_scene_retained(
        &mut self,
        scene: &Scene,
        size: Size<DevicePixels>,
    ) -> anyhow::Result<u64> {
        self.check_gpu_errors()?;
        self.ensure_render_target(size)?;
        let view = self
            .render_target
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Headless render target was not created"))?
            .view
            .clone();
        let report = self
            .core
            .render_frame_retained(scene, &view, size, wgpu::Color::BLACK)?;
        Ok(report.redrawn_pixels)
    }

    /// HERDR: blocks until submitted rendering has finished, for benchmarks.
    pub fn wait_for_gpu(&self) -> anyhow::Result<()> {
        self.core
            .resources
            .device
            .poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: None,
            })
            .map_err(|error| anyhow::anyhow!("{error:?}"))?;
        Ok(())
    }

    /// Copies the current render target back to the CPU. Dimensions come from the
    /// target texture itself, so the copy can never disagree with what was rendered.
    fn read_image(&mut self) -> anyhow::Result<image::RgbaImage> {
        let target = self
            .render_target
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Headless render target was not created"))?;
        let image = self.core.read_texture(&target.texture)?;
        self.check_gpu_errors()?;
        Ok(image)
    }
}

#[cfg(all(
    not(target_family = "wasm"),
    any(test, feature = "bench-support", feature = "test-support")
))]
impl gpui::PlatformHeadlessRenderer for WgpuHeadlessRenderer {
    fn render_scene_to_image(
        &mut self,
        scene: &Scene,
        size: Size<DevicePixels>,
    ) -> anyhow::Result<image::RgbaImage> {
        self.render(scene, size)?;
        self.read_image()
    }

    fn render_scene(&mut self, scene: &Scene, size: Size<DevicePixels>) -> anyhow::Result<()> {
        self.render(scene, size)
    }

    fn sprite_atlas(&self) -> Arc<dyn gpui::PlatformAtlas> {
        self.core.atlas.clone()
    }
}

fn instance_range(range: Range<usize>) -> Range<u32> {
    range.start as u32..range.end as u32
}

#[cfg(not(target_family = "wasm"))]
fn create_surface(
    instance: &wgpu::Instance,
    raw_window_handle: raw_window_handle::RawWindowHandle,
) -> anyhow::Result<wgpu::Surface<'static>> {
    unsafe {
        instance
            .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                // Fall back to the display handle already provided via InstanceDescriptor::display.
                raw_display_handle: None,
                raw_window_handle,
            })
            .map_err(|e| anyhow::anyhow!("{e}"))
    }
}

struct RenderingParameters {
    gamma_ratios: [f32; 4],
    grayscale_enhanced_contrast: f32,
    subpixel_enhanced_contrast: f32,
}

impl RenderingParameters {
    fn new() -> Self {
        use std::env;

        let gamma = env::var("ZED_FONTS_GAMMA")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1.8_f32)
            .clamp(1.0, 2.2);
        let gamma_ratios = get_gamma_correction_ratios(gamma);

        let grayscale_enhanced_contrast = env::var("ZED_FONTS_GRAYSCALE_ENHANCED_CONTRAST")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1.0_f32)
            .max(0.0);

        let subpixel_enhanced_contrast = env::var("ZED_FONTS_SUBPIXEL_ENHANCED_CONTRAST")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0.5_f32)
            .max(0.0);

        Self {
            gamma_ratios,
            grayscale_enhanced_contrast,
            subpixel_enhanced_contrast,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{
        BorderStyle, ColorSpace, ContentMask, Corners, Edges, Hsla, MonochromeSprite, PathCurve,
        PathPaint, PathTile, Point, PolychromeSprite, Quad, Shadow, Size, SubpixelSprite,
        Underline, linear_color_stop, linear_gradient,
    };
    #[cfg(target_os = "linux")]
    use gpui::{DevicePixels, PlatformHeadlessRenderer, Scene};

    #[cfg(target_os = "linux")]
    fn device_size(width: i32, height: i32) -> Size<DevicePixels> {
        Size {
            width: DevicePixels(width),
            height: DevicePixels(height),
        }
    }

    #[cfg(target_os = "linux")]
    fn solid_quad(x: f32, y: f32, width: f32, height: f32, color: Hsla) -> Quad {
        let bounds = Bounds {
            origin: Point {
                x: x.into(),
                y: y.into(),
            },
            size: Size {
                width: width.into(),
                height: height.into(),
            },
        };
        Quad {
            order: 0,
            border_style: BorderStyle::Solid,
            bounds,
            content_mask: ContentMask { bounds },
            background: color.into(),
            border_color: color,
            corner_radii: Corners::default(),
            border_widths: Edges::default(),
        }
    }

    /// Channels are compared with a small tolerance so the assertions hold across
    /// drivers without pinning exact rasterizer output.
    #[cfg(target_os = "linux")]
    fn assert_pixel(image: &image::RgbaImage, x: u32, y: u32, expected: [u8; 4]) {
        let actual = image.get_pixel(x, y).0;
        assert!(
            actual
                .iter()
                .zip(expected)
                .all(|(actual, expected)| actual.abs_diff(expected) <= 3),
            "pixel ({x}, {y}) was {actual:?}, expected {expected:?}"
        );
    }

    #[cfg(target_os = "linux")]
    const RED: [u8; 4] = [255, 0, 0, 255];
    #[cfg(target_os = "linux")]
    const BLUE: [u8; 4] = [0, 0, 255, 255];
    #[cfg(target_os = "linux")]
    const BLACK: [u8; 4] = [0, 0, 0, 255];

    #[cfg(target_os = "linux")]
    #[test]
    fn headless_renderer_draws_quads_with_distinct_colors() -> anyhow::Result<()> {
        let mut renderer = WgpuHeadlessRenderer::new()?;
        let mut scene = Scene::default();
        scene.insert_primitive(solid_quad(0.0, 0.0, 32.0, 32.0, gpui::red()));
        scene.insert_primitive(solid_quad(32.0, 0.0, 32.0, 32.0, gpui::blue()));
        scene.finish();

        let image = renderer.render_scene_to_image(&scene, device_size(64, 32))?;
        assert_eq!(image.dimensions(), (64, 32));
        assert_pixel(&image, 8, 16, RED);
        assert_pixel(&image, 24, 16, RED);
        assert_pixel(&image, 40, 16, BLUE);
        assert_pixel(&image, 56, 16, BLUE);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn headless_renderer_captures_each_requested_size() -> anyhow::Result<()> {
        let mut renderer = WgpuHeadlessRenderer::new()?;
        let mut scene = Scene::default();
        scene.insert_primitive(solid_quad(2.0, 2.0, 4.0, 3.0, gpui::red()));
        scene.finish();

        // 13 px rows are 52 bytes, forcing readback to strip copy-row padding.
        let image = renderer.render_scene_to_image(&scene, device_size(13, 7))?;
        assert_eq!(image.dimensions(), (13, 7));
        assert_pixel(&image, 0, 0, BLACK);
        assert_pixel(&image, 3, 3, RED);
        assert_pixel(&image, 12, 6, BLACK);

        let image = renderer.render_scene_to_image(&scene, device_size(17, 9))?;
        assert_eq!(image.dimensions(), (17, 9));
        assert_pixel(&image, 3, 3, RED);
        assert_pixel(&image, 16, 8, BLACK);

        let image = renderer.render_scene_to_image(&Scene::default(), device_size(13, 7))?;
        assert_eq!(image.dimensions(), (13, 7));
        assert!(image.pixels().all(|pixel| pixel.0 == BLACK));
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn headless_renderer_reuses_target_for_same_size() -> anyhow::Result<()> {
        let mut renderer = WgpuHeadlessRenderer::new()?;
        let target_texture = |renderer: &WgpuHeadlessRenderer| {
            renderer
                .render_target
                .as_ref()
                .map(|target| target.texture.clone())
        };

        renderer.render_scene(&Scene::default(), device_size(16, 16))?;
        let first = target_texture(&renderer);
        assert!(first.is_some());

        renderer.render_scene(&Scene::default(), device_size(16, 16))?;
        assert_eq!(target_texture(&renderer), first);

        renderer.render_scene(&Scene::default(), device_size(16, 17))?;
        assert_ne!(target_texture(&renderer), first);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn headless_renderer_rejects_invalid_sizes() -> anyhow::Result<()> {
        let mut renderer = WgpuHeadlessRenderer::new()?;
        let too_large = renderer.core.max_texture_size as i32 + 1;

        for size in [
            device_size(0, 8),
            device_size(8, 0),
            device_size(-1, 8),
            device_size(too_large, 8),
        ] {
            assert!(
                renderer.render_scene(&Scene::default(), size).is_err(),
                "{size:?} should be rejected"
            );
            assert!(
                renderer
                    .render_scene_to_image(&Scene::default(), size)
                    .is_err(),
                "{size:?} should be rejected"
            );
        }

        // Rejection must leave the renderer usable.
        let image = renderer.render_scene_to_image(&Scene::default(), device_size(4, 4))?;
        assert_eq!(image.dimensions(), (4, 4));
        Ok(())
    }

    #[test]
    fn webgl_shader_is_valid_wgsl_without_storage_buffers() {
        assert!(!WEBGL_SHADERS.contains("var<storage"));
        validate_wgsl(WEBGL_SHADERS, naga::valid::Capabilities::empty());
    }

    #[test]
    fn storage_buffer_shader_is_valid_wgsl() {
        validate_wgsl(STORAGE_BUFFER_SHADERS, naga::valid::Capabilities::empty());
    }

    #[test]
    fn subpixel_shader_is_valid_wgsl() {
        validate_wgsl(
            SUBPIXEL_SHADERS,
            naga::valid::Capabilities::DUAL_SOURCE_BLENDING,
        );
    }

    fn validate_wgsl(source: &str, capabilities: naga::valid::Capabilities) {
        let module = naga::front::wgsl::parse_str(source).expect("shader should parse");
        naga::valid::Validator::new(naga::valid::ValidationFlags::all(), capabilities)
            .validate(&module)
            .expect("shader should validate");
    }

    #[test]
    fn webgl_record_sizes_match_shader_word_strides() {
        assert_eq!(std::mem::size_of::<Quad>(), 40 * 4);
        assert_eq!(std::mem::size_of::<Shadow>(), 28 * 4);
        assert_eq!(std::mem::size_of::<PathTile>(), 14 * 4);
        assert_eq!(std::mem::size_of::<PathCurve>(), 10 * 4);
        assert_eq!(std::mem::size_of::<PathPaint>(), 28 * 4);
        assert_eq!(std::mem::size_of::<Underline>(), 16 * 4);
        assert_eq!(std::mem::size_of::<MonochromeSprite>(), 28 * 4);
        assert_eq!(std::mem::size_of::<SubpixelSprite>(), 28 * 4);
        assert_eq!(std::mem::size_of::<PolychromeSprite>(), 24 * 4);
    }

    #[test]
    fn webgl_quad_layout_matches_fixed_decoder() {
        let quad = Quad {
            order: 41,
            border_style: BorderStyle::Dashed,
            bounds: Bounds {
                origin: Point {
                    x: 1.0.into(),
                    y: 2.0.into(),
                },
                size: Size {
                    width: 3.0.into(),
                    height: 4.0.into(),
                },
            },
            content_mask: ContentMask {
                bounds: Bounds {
                    origin: Point {
                        x: 5.0.into(),
                        y: 6.0.into(),
                    },
                    size: Size {
                        width: 7.0.into(),
                        height: 8.0.into(),
                    },
                },
            },
            background: linear_gradient(
                11.0,
                linear_color_stop(
                    Hsla {
                        h: 12.0,
                        s: 13.0,
                        l: 14.0,
                        a: 15.0,
                    },
                    16.0,
                ),
                linear_color_stop(
                    Hsla {
                        h: 17.0,
                        s: 18.0,
                        l: 19.0,
                        a: 20.0,
                    },
                    21.0,
                ),
            )
            .color_space(ColorSpace::Oklab),
            border_color: Hsla {
                h: 22.0,
                s: 23.0,
                l: 24.0,
                a: 25.0,
            },
            corner_radii: Corners {
                top_left: 26.0.into(),
                top_right: 27.0.into(),
                bottom_right: 28.0.into(),
                bottom_left: 29.0.into(),
            },
            border_widths: Edges {
                top: 30.0.into(),
                right: 31.0.into(),
                bottom: 32.0.into(),
                left: 33.0.into(),
            },
        };

        let bytes = unsafe { WgpuRendererCore::instance_bytes(std::slice::from_ref(&quad)) };
        let words: &[u32] = bytemuck::cast_slice(bytes);
        assert_eq!(
            words,
            &[
                41,
                1,
                1.0_f32.to_bits(),
                2.0_f32.to_bits(),
                3.0_f32.to_bits(),
                4.0_f32.to_bits(),
                5.0_f32.to_bits(),
                6.0_f32.to_bits(),
                7.0_f32.to_bits(),
                8.0_f32.to_bits(),
                1,
                1,
                0,
                0,
                0,
                0,
                11.0_f32.to_bits(),
                12.0_f32.to_bits(),
                13.0_f32.to_bits(),
                14.0_f32.to_bits(),
                15.0_f32.to_bits(),
                16.0_f32.to_bits(),
                17.0_f32.to_bits(),
                18.0_f32.to_bits(),
                19.0_f32.to_bits(),
                20.0_f32.to_bits(),
                21.0_f32.to_bits(),
                0,
                22.0_f32.to_bits(),
                23.0_f32.to_bits(),
                24.0_f32.to_bits(),
                25.0_f32.to_bits(),
                26.0_f32.to_bits(),
                27.0_f32.to_bits(),
                28.0_f32.to_bits(),
                29.0_f32.to_bits(),
                30.0_f32.to_bits(),
                31.0_f32.to_bits(),
                32.0_f32.to_bits(),
                33.0_f32.to_bits(),
            ]
        );
    }

    // HERDR: partial redraw (`damage.rs`). Frames drawn with partial redraw must match full
    // redraws pixel for pixel, whatever changes between them.

    #[cfg(target_os = "linux")]
    use gpui::{
        AtlasKey, AtlasTile, FontId, GlyphId, ImageId, PathBuilder, PlatformAtlas,
        RenderGlyphParams, RenderImageParams, TransformationMatrix, point, px,
    };

    #[cfg(target_os = "linux")]
    fn scaled_bounds(x: f32, y: f32, width: f32, height: f32) -> Bounds<ScaledPixels> {
        Bounds {
            origin: Point {
                x: ScaledPixels(x),
                y: ScaledPixels(y),
            },
            size: Size {
                width: ScaledPixels(width),
                height: ScaledPixels(height),
            },
        }
    }

    #[cfg(target_os = "linux")]
    fn corners(radius: f32) -> Corners<ScaledPixels> {
        Corners {
            top_left: ScaledPixels(radius),
            top_right: ScaledPixels(radius),
            bottom_right: ScaledPixels(radius),
            bottom_left: ScaledPixels(radius),
        }
    }

    #[cfg(target_os = "linux")]
    fn panel(bounds: Bounds<ScaledPixels>, mask: ContentMask<ScaledPixels>, radius: f32) -> Quad {
        Quad {
            order: 0,
            border_style: BorderStyle::Solid,
            bounds,
            content_mask: mask,
            background: gpui::hsla(0.6, 0.2, 0.15, 1.0).into(),
            border_color: gpui::hsla(0.6, 0.3, 0.4, 1.0),
            corner_radii: corners(radius),
            border_widths: Edges {
                top: ScaledPixels(1.0),
                right: ScaledPixels(1.0),
                bottom: ScaledPixels(1.0),
                left: ScaledPixels(1.0),
            },
        }
    }

    /// A glyph-like 8x16 alpha mask; `seed` picks the pattern and the atlas key.
    #[cfg(target_os = "linux")]
    fn glyph_tile(atlas: &dyn PlatformAtlas, seed: u32) -> AtlasTile {
        let key = AtlasKey::Glyph(RenderGlyphParams {
            font_id: FontId(0),
            glyph_id: GlyphId(seed),
            font_size: px(14.0),
            subpixel_variant: Point::default(),
            scale_factor: 1.0,
            is_emoji: false,
            subpixel_rendering: false,
            dilation: 0,
            foreground: [0; 4],
        });
        let bytes: Vec<u8> = (0..8 * 16u32)
            .map(|i| {
                let (x, y) = (i % 8, i / 8);
                if (x + y + seed).is_multiple_of(3) || x == seed % 8 {
                    255
                } else {
                    (x * 23 + y * 7 + seed * 41) as u8
                }
            })
            .collect();
        atlas
            .get_or_insert_with(key, &mut || {
                Ok(Some((
                    device_size(8, 16),
                    std::borrow::Cow::Owned(bytes.clone()),
                )))
            })
            .expect("atlas insert")
            .expect("atlas tile")
    }

    /// A 16x16 BGRA icon.
    #[cfg(target_os = "linux")]
    fn icon_tile(atlas: &dyn PlatformAtlas, seed: usize) -> AtlasTile {
        let key = AtlasKey::Image(RenderImageParams {
            image_id: ImageId(seed),
            frame_index: 0,
        });
        let bytes: Vec<u8> = (0..16 * 16usize)
            .flat_map(|i| {
                let (x, y) = (i % 16, i / 16);
                let alpha = if (x as i32 - 8).pow(2) + (y as i32 - 8).pow(2) < 49 {
                    255
                } else {
                    0
                };
                [(x * 16) as u8, (y * 16) as u8, (seed * 60) as u8, alpha]
            })
            .collect();
        atlas
            .get_or_insert_with(key, &mut || {
                Ok(Some((
                    device_size(16, 16),
                    std::borrow::Cow::Owned(bytes.clone()),
                )))
            })
            .expect("atlas insert")
            .expect("atlas tile")
    }

    #[cfg(target_os = "linux")]
    fn text(tile: AtlasTile, x: f32, y: f32, mask: ContentMask<ScaledPixels>) -> MonochromeSprite {
        MonochromeSprite {
            order: 0,
            animation: Default::default(),
            bounds: scaled_bounds(x, y, 8.0, 16.0),
            content_mask: mask,
            color: gpui::hsla(0.0, 0.0, 0.9, 1.0),
            tile,
            transformation: TransformationMatrix::unit(),
        }
    }

    #[cfg(target_os = "linux")]
    fn triangle(x: f32, y: f32, size: f32, frame: Size<DevicePixels>) -> PaintedPath {
        let mut builder = PathBuilder::fill();
        builder.move_to(point(px(x), px(y)));
        builder.line_to(point(px(x + size), px(y)));
        builder.line_to(point(px(x + size / 2.0), px(y + size)));
        builder.close();
        let mask = ContentMask {
            bounds: Bounds {
                origin: point(px(0.0), px(0.0)),
                size: Size {
                    width: px(frame.width.0 as f32),
                    height: px(frame.height.0 as f32),
                },
            },
        };
        PaintedPath::new(
            builder.build().expect("triangle path"),
            1.0,
            mask,
            gpui::hsla(0.1, 0.8, 0.5, 0.8).into(),
        )
    }

    #[cfg(target_os = "linux")]
    #[derive(Clone, Copy)]
    struct TestFrame {
        probe: u32,
        cursor_x: f32,
        shadow_hue: f32,
        path_size: f32,
        icon: bool,
        rotated: bool,
        radius: f32,
        new_glyph: bool,
        extra_layer: bool,
        icon_seed: usize,
    }

    /// A small window-like scene: background, sidebar, a rounded bordered panel with a drop
    /// shadow, text rows, a cursor, an underline, an icon, a path and optional extras.
    #[cfg(target_os = "linux")]
    fn test_scene(atlas: &dyn PlatformAtlas, size: Size<DevicePixels>, frame: &TestFrame) -> Scene {
        let (width, height) = (size.width.0 as f32, size.height.0 as f32);
        let mask = ContentMask {
            bounds: scaled_bounds(0.0, 0.0, width, height),
        };
        let mut scene = Scene::default();
        scene.insert_primitive(solid_quad(
            0.0,
            0.0,
            width,
            height,
            gpui::hsla(0.6, 0.1, 0.08, 1.0),
        ));
        let mut sidebar = solid_quad(0.0, 0.0, 60.0, height, gpui::hsla(0.6, 0.1, 0.12, 1.0));
        sidebar.border_widths.right = ScaledPixels(1.0);
        sidebar.border_color = gpui::hsla(0.6, 0.1, 0.3, 1.0);
        scene.insert_primitive(sidebar);
        let panel_bounds = scaled_bounds(66.0, 10.0, width - 76.0, height - 20.0);
        scene.insert_primitive(Shadow {
            order: 0,
            blur_radius: ScaledPixels(8.0),
            bounds: panel_bounds,
            corner_radii: corners(frame.radius),
            content_mask: mask,
            color: gpui::hsla(frame.shadow_hue, 0.5, 0.3, 0.6),
            shape_bounds: panel_bounds,
            shape_corner_radii: corners(frame.radius),
            inset: false.into(),
            pad: 0,
        });
        scene.insert_primitive(panel(panel_bounds, mask, frame.radius));
        let a = glyph_tile(atlas, 1);
        let b = glyph_tile(atlas, 2);
        for row in 0..8 {
            for column in 0..20 {
                let tile = if row == 3 && !frame.probe.is_multiple_of(2) {
                    b
                } else {
                    a
                };
                let x = 72.0 + column as f32 * 9.0;
                scene.insert_primitive(text(tile, x, 18.0 + row as f32 * 18.0, mask));
            }
        }
        if frame.new_glyph {
            scene.insert_primitive(text(glyph_tile(atlas, 3), 72.0, 168.0, mask));
        }
        scene.insert_primitive(solid_quad(
            frame.cursor_x,
            18.0 + 3.0 * 18.0,
            8.0,
            16.0,
            gpui::hsla(0.3, 0.8, 0.6, 1.0),
        ));
        scene.insert_primitive(Underline {
            order: 0,
            pad: 0,
            bounds: scaled_bounds(72.0, 18.0 + 5.0 * 18.0 + 15.0, 120.0, 2.0),
            content_mask: mask,
            color: gpui::hsla(0.0, 0.7, 0.6, 1.0),
            thickness: ScaledPixels(1.0),
            wavy: true.into(),
        });
        if frame.icon {
            scene.insert_primitive(PolychromeSprite {
                order: 0,
                pad: 0,
                grayscale: false.into(),
                opacity: 1.0,
                bounds: scaled_bounds(20.0, 20.0, 16.0, 16.0),
                content_mask: mask,
                corner_radii: corners(3.0),
                tile: icon_tile(atlas, frame.icon_seed),
            });
        }
        scene.insert_primitive(triangle(230.0, 120.0, frame.path_size, size));
        if frame.rotated {
            let mut sprite = text(a, 250.0, 40.0, mask);
            let (sin, cos) = 0.5f32.sin_cos();
            sprite.transformation = TransformationMatrix {
                rotation_scale: [[cos, -sin], [sin, cos]],
                translation: [40.0, -100.0],
            };
            scene.insert_primitive(sprite);
        }
        if frame.extra_layer {
            // Painted under everything after it, shifting their draw order numbers.
            scene.insert_primitive(solid_quad(
                4.0,
                150.0,
                30.0,
                30.0,
                gpui::hsla(0.9, 0.6, 0.5, 1.0),
            ));
        }
        scene.finish();
        scene
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn partial_redraw_matches_full_redraw() -> anyhow::Result<()> {
        let mut partial = WgpuHeadlessRenderer::new()?;
        let mut full = WgpuHeadlessRenderer::new()?;
        eprintln!(
            "adapter: {} ({:?})",
            partial.core.adapter_info.name, partial.core.adapter_info.backend
        );
        let base = TestFrame {
            probe: 0,
            cursor_x: 72.0,
            shadow_hue: 0.6,
            path_size: 40.0,
            icon: true,
            rotated: false,
            radius: 8.0,
            new_glyph: false,
            extra_layer: false,
            icon_seed: 1,
        };
        let frames = [
            base,
            base,
            TestFrame { probe: 1, ..base },
            TestFrame {
                probe: 1,
                cursor_x: 81.0,
                ..base
            },
            TestFrame {
                probe: 1,
                cursor_x: 81.0,
                shadow_hue: 0.1,
                ..base
            },
            TestFrame {
                probe: 2,
                cursor_x: 81.0,
                shadow_hue: 0.1,
                path_size: 55.0,
                ..base
            },
            TestFrame {
                probe: 2,
                path_size: 55.0,
                icon: false,
                ..base
            },
            TestFrame {
                probe: 3,
                path_size: 55.0,
                icon: false,
                rotated: true,
                ..base
            },
            TestFrame {
                probe: 3,
                rotated: true,
                new_glyph: true,
                ..base
            },
            TestFrame {
                probe: 3,
                rotated: true,
                new_glyph: true,
                extra_layer: true,
                ..base
            },
            TestFrame {
                probe: 4,
                rotated: true,
                radius: 2.0,
                ..base
            },
            TestFrame { probe: 5, ..base },
            TestFrame { probe: 5, ..base },
            // The icon's image is dropped from the atlas and another one takes its slot.
            TestFrame {
                probe: 5,
                icon_seed: 4,
                ..base
            },
        ];
        let mut redrawn = Vec::new();
        for (index, frame) in frames.iter().enumerate() {
            if index == 13 {
                for renderer in [&partial, &full] {
                    renderer
                        .sprite_atlas()
                        .remove(&AtlasKey::Image(RenderImageParams {
                            image_id: ImageId(1),
                            frame_index: 0,
                        }));
                }
            }
            // One frame at another size: everything is redrawn, then partial resumes.
            let size = if index == 6 {
                device_size(320, 210)
            } else {
                device_size(300, 200)
            };
            let scene = test_scene(&*partial.sprite_atlas(), size, frame);
            redrawn.push(partial.render_scene_retained(&scene, size)?);
            let actual = partial.read_image()?;
            let scene = test_scene(&*full.sprite_atlas(), size, frame);
            let expected = full.render_scene_to_image(&scene, size)?;
            assert_eq!(actual.dimensions(), expected.dimensions());
            let differing = actual
                .pixels()
                .zip(expected.pixels())
                .filter(|(actual, expected)| actual != expected)
                .count();
            assert_eq!(
                differing, 0,
                "frame {index}: {differing} pixels differ from a full redraw (redrawn: {redrawn:?})"
            );
        }
        let whole = 300 * 200;
        assert_eq!(redrawn[0], whole, "the first frame is drawn in full");
        assert_eq!(
            redrawn[1], 0,
            "an unchanged frame redraws nothing: {redrawn:?}"
        );
        assert!(redrawn[2] > 0 && redrawn[2] <= whole / 4, "{redrawn:?}");
        assert!(redrawn[3] > 0 && redrawn[3] <= whole / 4, "{redrawn:?}");
        // A glyph uploaded for the first time fills fresh atlas space: still partial (this
        // frame also brings the icon back and resizes the path).
        assert!(redrawn[8] > 0 && redrawn[8] < whole / 2, "{redrawn:?}");
        assert!(redrawn[9] > 0 && redrawn[9] <= whole / 4, "{redrawn:?}");
        assert_eq!(redrawn[12], 0, "{redrawn:?}");
        // A removed tile's space may be reused with other pixels: everything is redrawn.
        assert_eq!(redrawn[13], whole, "{redrawn:?}");
        Ok(())
    }

    #[test]
    fn retained_frame_shaders_are_valid_wgsl() {
        validate_wgsl(RETAINED_CLEAR_SHADER, naga::valid::Capabilities::empty());
        validate_wgsl(RETAINED_BLIT_SHADER, naga::valid::Capabilities::empty());
    }

    /// A terminal-like 1280x857 window: background, sidebar with icons and labels, a rounded
    /// bordered terminal panel with a drop shadow, 45 rows of 120 columns of text, a cursor
    /// and a status bar. `probe` flips the glyphs of one row, like typing on one line.
    #[cfg(target_os = "linux")]
    fn terminal_scene(atlas: &dyn PlatformAtlas, size: Size<DevicePixels>, probe: u32) -> Scene {
        let (width, height) = (size.width.0 as f32, size.height.0 as f32);
        let mask = ContentMask {
            bounds: scaled_bounds(0.0, 0.0, width, height),
        };
        let glyphs: Vec<AtlasTile> = (1..=6).map(|seed| glyph_tile(atlas, seed)).collect();
        let mut scene = Scene::default();
        scene.insert_primitive(solid_quad(
            0.0,
            0.0,
            width,
            height,
            gpui::hsla(0.6, 0.1, 0.08, 1.0),
        ));
        let mut sidebar = solid_quad(0.0, 0.0, 220.0, height, gpui::hsla(0.6, 0.1, 0.12, 1.0));
        sidebar.border_widths.right = ScaledPixels(1.0);
        sidebar.border_color = gpui::hsla(0.6, 0.1, 0.3, 1.0);
        scene.insert_primitive(sidebar);
        for item in 0..12 {
            let y = 16.0 + item as f32 * 28.0;
            scene.insert_primitive(PolychromeSprite {
                order: 0,
                pad: 0,
                grayscale: false.into(),
                opacity: 1.0,
                bounds: scaled_bounds(12.0, y, 16.0, 16.0),
                content_mask: mask,
                corner_radii: corners(3.0),
                tile: icon_tile(atlas, item % 3),
            });
            for column in 0..18 {
                let tile = glyphs[(item + column) % glyphs.len()];
                scene.insert_primitive(text(tile, 36.0 + column as f32 * 9.0, y, mask));
            }
        }
        let panel_bounds = scaled_bounds(228.0, 8.0, width - 236.0, height - 40.0);
        scene.insert_primitive(Shadow {
            order: 0,
            blur_radius: ScaledPixels(10.0),
            bounds: panel_bounds,
            corner_radii: corners(8.0),
            content_mask: mask,
            color: gpui::hsla(0.0, 0.0, 0.0, 0.5),
            shape_bounds: panel_bounds,
            shape_corner_radii: corners(8.0),
            inset: false.into(),
            pad: 0,
        });
        scene.insert_primitive(panel(panel_bounds, mask, 8.0));
        for row in 0..45 {
            for column in 0..115 {
                let glyph = if row == 20 {
                    (probe as usize) % 2
                } else {
                    (row * 7 + column * 3) % glyphs.len()
                };
                let x = 240.0 + column as f32 * 9.0;
                scene.insert_primitive(text(glyphs[glyph], x, 16.0 + row as f32 * 17.6, mask));
            }
        }
        scene.insert_primitive(solid_quad(
            240.0 + 28.0 * 9.0,
            16.0 + 20.0 * 17.6,
            8.0,
            16.0,
            gpui::hsla(0.3, 0.8, 0.6, 1.0),
        ));
        let mut status = solid_quad(
            0.0,
            height - 28.0,
            width,
            28.0,
            gpui::hsla(0.6, 0.1, 0.1, 1.0),
        );
        status.border_widths.top = ScaledPixels(1.0);
        status.border_color = gpui::hsla(0.6, 0.1, 0.3, 1.0);
        scene.insert_primitive(status);
        scene.finish();
        scene
    }

    /// `cargo test --release --features test-support --lib partial_redraw_benchmark -- --ignored --nocapture`
    /// On a software adapter (lavapipe) this shows what partial redraw saves per frame.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "benchmark"]
    fn partial_redraw_benchmark() -> anyhow::Result<()> {
        let size = device_size(1280, 857);
        let frames = 20;
        let mut renderer = WgpuHeadlessRenderer::new()?;
        eprintln!("adapter: {:?}", renderer.core.adapter_info);
        let atlas = renderer.sprite_atlas();
        let scenes: Vec<Scene> = (0..frames)
            .map(|i| terminal_scene(&*atlas, size, i))
            .collect();
        eprintln!("scene: {}", scene_inventory(&scenes[0]).replace(' ', ", "));
        // Warm up: shader compilation, atlas uploads, first retained frame.
        renderer.render_scene(&scenes[0], size)?;
        renderer.render_scene_retained(&scenes[0], size)?;
        renderer.wait_for_gpu()?;

        let time = |renderer: &mut WgpuHeadlessRenderer,
                    draw: &dyn Fn(&mut WgpuHeadlessRenderer, &Scene) -> anyhow::Result<()>|
         -> anyhow::Result<f64> {
            let start = std::time::Instant::now();
            for scene in &scenes {
                draw(renderer, scene)?;
                renderer.wait_for_gpu()?;
            }
            Ok(start.elapsed().as_secs_f64() * 1000.0 / frames as f64)
        };
        let full = time(&mut renderer, &|r, scene| r.render_scene(scene, size))?;
        let partial = time(&mut renderer, &|r, scene| {
            r.render_scene_retained(scene, size).map(|_| ())
        })?;
        let unchanged = time(&mut renderer, &|r, _| {
            r.render_scene_retained(&scenes[0], size).map(|_| ())
        })?;
        eprintln!("full redraw:    {full:7.2} ms/frame");
        eprintln!("partial redraw: {partial:7.2} ms/frame (one text row changes per frame)");
        eprintln!(
            "partial redraw: {unchanged:7.2} ms/frame (nothing changes: hashing and the copy out)"
        );

        // What each kind of primitive costs to rasterize over the whole window.
        let mask = ContentMask {
            bounds: scaled_bounds(0.0, 0.0, 1280.0, 857.0),
        };
        let single = |primitive: gpui::Primitive| {
            let mut scene = Scene::default();
            scene.insert_primitive(primitive);
            scene.finish();
            scene
        };
        let whole = scaled_bounds(0.0, 0.0, 1280.0, 857.0);
        let cases: Vec<(&str, Scene)> = vec![
            (
                "full-window plain quad",
                single(solid_quad(0.0, 0.0, 1280.0, 857.0, gpui::red()).into()),
            ),
            (
                "full-window rounded bordered quad",
                single(panel(whole, mask, 8.0).into()),
            ),
            (
                "full-window drop shadow",
                single(
                    Shadow {
                        order: 0,
                        blur_radius: ScaledPixels(10.0),
                        bounds: scaled_bounds(30.0, 30.0, 1220.0, 797.0),
                        corner_radii: corners(8.0),
                        content_mask: mask,
                        color: gpui::hsla(0.0, 0.0, 0.0, 0.5),
                        shape_bounds: scaled_bounds(30.0, 30.0, 1220.0, 797.0),
                        shape_corner_radii: corners(8.0),
                        inset: false.into(),
                        pad: 0,
                    }
                    .into(),
                ),
            ),
            ("empty frame (clear only)", Scene::default()),
        ];
        for (name, scene) in &cases {
            renderer.render_scene(scene, size)?;
            renderer.wait_for_gpu()?;
            let start = std::time::Instant::now();
            for _ in 0..frames {
                renderer.render_scene(scene, size)?;
                renderer.wait_for_gpu()?;
            }
            let ms = start.elapsed().as_secs_f64() * 1000.0 / frames as f64;
            eprintln!("{name:34} {ms:7.2} ms/frame");
        }
        Ok(())
    }
}
