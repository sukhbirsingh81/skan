//! Inspection of a structure built from several boxes that share one frame.
//!
//! A tower on a podium, an L-shaped block or a building with a wing is modelled
//! as axis-aligned blocks that may touch or overlap. Where one block covers part
//! of another block's face, that part is inside the structure: it gets no
//! viewpoints and does not count towards coverage. The rest of each selected
//! face is split into rectangles and imaged with the same grids as a single box.
//!
//! The flight sweeps the sides of one block at a time, always moving on to the
//! nearest block left, then flies the roofs, nearest first. Every connection
//! goes through the same collision-checked route planner, so the separate
//! sweeps are stitched into one flight.

use serde::Serialize;

use super::{
    Building, Capture, Face, FaceCoverage, FacePlane, InspectionError, InspectionSpec,
    MAX_COVERAGE_CELLS, MAX_VIEWPOINTS, PoseLimits, PoseTrajectory, Position, Region, RouteOptions,
    Viewpoint, World, check_endpoints, face_plane, fly, nearest, region_viewpoints, sees,
    station_count, sweep_roof, sweep_sides,
};

/// Most blocks in one structure.
pub const MAX_BLOCKS: usize = 32;
/// How far outside a face another block must reach to cover it, in metres.
/// Blocks closer than this count as touching.
const TOUCH: f64 = 0.05;
/// Uncovered strips narrower than this are treated as covered, in metres.
const MIN_REGION: f64 = 0.3;
const SAME: f64 = 1e-6;

/// One face of one block of a structure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, serde::Deserialize)]
pub struct Surface {
    /// Index of the block.
    pub block: usize,
    /// The face of that block.
    pub face: Face,
}

/// Coverage of one surface. Cells inside the structure are hidden and not counted.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SurfaceCoverage {
    /// Index of the block.
    pub block: usize,
    /// The cell grid over the whole face, with view counts.
    pub coverage: FaceCoverage,
    /// Whether each cell lies inside another block, in the order of the views.
    pub hidden: Vec<bool>,
}

impl SurfaceCoverage {
    /// Number of cells that are part of the outside of the structure.
    pub fn exposed(&self) -> usize {
        self.hidden.iter().filter(|&&hidden| !hidden).count()
    }

    /// Number of exposed cells seen at least once.
    pub fn seen(&self) -> usize {
        self.coverage
            .views
            .iter()
            .zip(&self.hidden)
            .filter(|&(&views, &hidden)| !hidden && views > 0)
            .count()
    }

    /// Fraction of exposed cells seen at least once.
    pub fn fraction(&self) -> f64 {
        match self.exposed() {
            0 => 0.0,
            exposed => self.seen() as f64 / exposed as f64,
        }
    }
}

/// A planned inspection of a structure made of several blocks.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StructureInspection {
    /// Timed reference with camera poses.
    pub trajectory: PoseTrajectory,
    /// Distinct stop positions in flight order.
    pub waypoints: Vec<Position>,
    /// Viewpoints flown, in order, with capture times.
    pub captures: Vec<Capture>,
    /// Viewpoints dropped because they were blocked, outside the airspace or unreachable.
    pub skipped: usize,
    /// Coverage of each inspected surface that is at least partly outside.
    pub coverage: Vec<SurfaceCoverage>,
    /// Total path length in metres.
    pub distance: f64,
}

fn validate(
    blocks: &[Building],
    surfaces: &[Surface],
    spec: &InspectionSpec,
) -> Result<(), InspectionError> {
    spec.validate_flight()?;
    if blocks.is_empty() || blocks.len() > MAX_BLOCKS {
        return Err(InspectionError::Invalid("block count"));
    }
    if surfaces.is_empty() {
        return Err(InspectionError::Invalid("no surfaces selected"));
    }
    if surfaces.iter().any(|surface| surface.block >= blocks.len()) {
        return Err(InspectionError::Invalid("surface of a missing block"));
    }
    Ok(())
}

fn unique(surfaces: &[Surface]) -> Vec<Surface> {
    let mut seen: Vec<Surface> = Vec::new();
    for &surface in surfaces {
        if !seen.contains(&surface) {
            seen.push(surface);
        }
    }
    seen
}

/// The parts of a face covered by other blocks, in face coordinates.
fn covers(blocks: &[Building], block: usize, plane: &FacePlane) -> Vec<Region> {
    let axis = (0..3).find(|&i| plane.normal[i] != 0.0).unwrap_or(2);
    let probe = plane.origin[axis] + plane.normal[axis] * TOUCH;
    blocks
        .iter()
        .enumerate()
        .filter(|&(other, _)| other != block)
        .filter_map(|(_, building)| {
            let low = building.bounds().min().components();
            let high = building.bounds().max().components();
            if !(low[axis] < probe && probe < high[axis]) {
                return None;
            }
            // Project the block's two corners into face coordinates.
            let coordinates = |point: [f64; 3]| {
                let d: [f64; 3] = std::array::from_fn(|i| point[i] - plane.origin[i]);
                (super::dot(d, plane.u), super::dot(d, plane.v))
            };
            let (sa, ta) = coordinates(low);
            let (sb, tb) = coordinates(high);
            let region = Region {
                s0: sa.min(sb).max(0.0),
                s1: sa.max(sb).min(plane.width),
                t0: ta.min(tb).max(0.0),
                t1: ta.max(tb).min(plane.height),
            };
            (region.s0 < region.s1 && region.t0 < region.t1).then_some(region)
        })
        .collect()
}

fn covered(covers: &[Region], s: f64, t: f64) -> bool {
    covers
        .iter()
        .any(|c| c.s0 < s && s < c.s1 && c.t0 < t && t < c.t1)
}

/// Splits the uncovered part of a face into rectangles: strips between every
/// covering edge along u, each split into uncovered runs along v, with equal runs
/// of neighbouring strips merged.
fn exposed_regions(plane: &FacePlane, covers: &[Region]) -> Vec<Region> {
    if covers.is_empty() {
        return vec![Region::whole(plane)];
    }
    let breaks = |edges: &mut Vec<f64>| {
        edges.sort_by(f64::total_cmp);
        edges.dedup_by(|a, b| (*a - *b).abs() < SAME);
    };
    let mut s_edges = vec![0.0, plane.width];
    let mut t_edges = vec![0.0, plane.height];
    for c in covers {
        s_edges.extend([c.s0, c.s1]);
        t_edges.extend([c.t0, c.t1]);
    }
    breaks(&mut s_edges);
    breaks(&mut t_edges);
    let mut regions: Vec<Region> = Vec::new();
    for strip in s_edges.windows(2) {
        let (s0, s1) = (strip[0], strip[1]);
        let s = 0.5 * (s0 + s1);
        let mut runs: Vec<(f64, f64)> = Vec::new();
        for cell in t_edges.windows(2) {
            if covered(covers, s, 0.5 * (cell[0] + cell[1])) {
                continue;
            }
            match runs.last_mut() {
                Some(run) if (run.1 - cell[0]).abs() < SAME => run.1 = cell[1],
                _ => runs.push((cell[0], cell[1])),
            }
        }
        for (t0, t1) in runs {
            if let Some(region) = regions.iter_mut().find(|r| {
                (r.s1 - s0).abs() < SAME && (r.t0 - t0).abs() < SAME && (r.t1 - t1).abs() < SAME
            }) {
                region.s1 = s1;
            } else {
                regions.push(Region { s0, s1, t0, t1 });
            }
        }
    }
    regions.retain(|r| r.s1 - r.s0 >= MIN_REGION && r.t1 - r.t0 >= MIN_REGION);
    regions
}

/// Viewpoint columns for the uncovered rectangles of one surface, ordered along u.
fn surface_viewpoints(
    blocks: &[Building],
    surface: Surface,
    spec: &InspectionSpec,
) -> Result<Vec<Vec<Viewpoint>>, InspectionError> {
    let plane = face_plane(blocks[surface.block], surface.face);
    let mut regions = exposed_regions(&plane, &covers(blocks, surface.block, &plane));
    regions.sort_by(|a, b| a.s0.total_cmp(&b.s0).then(a.t0.total_cmp(&b.t0)));
    let mut columns = Vec::new();
    for region in regions {
        columns.extend(region_viewpoints(
            &plane,
            surface.face,
            surface.block,
            region,
            spec,
        )?);
    }
    Ok(columns)
}

/// Rejects a structure whose viewpoint grids exceed the budget before building them.
fn check_budget(
    blocks: &[Building],
    surfaces: &[Surface],
    spec: &InspectionSpec,
) -> Result<(), InspectionError> {
    let (footprint_w, footprint_h) = spec.camera.footprint(spec.standoff);
    let mut total = 0_usize;
    for &surface in surfaces {
        let plane = face_plane(blocks[surface.block], surface.face);
        for region in exposed_regions(&plane, &covers(blocks, surface.block, &plane)) {
            total = total.saturating_add(
                station_count(region.s1 - region.s0, footprint_w, spec.overlap).saturating_mul(
                    station_count(region.t1 - region.t0, footprint_h, spec.overlap),
                ),
            );
        }
    }
    if total > MAX_VIEWPOINTS {
        return Err(InspectionError::Budget(
            "too many viewpoints; increase the stand-off or reduce the overlap",
        ));
    }
    Ok(())
}

/// Orders the viewpoints of every selected surface into one sweep.
///
/// The sides of one block are flown counter-clockwise as for a single box. The
/// next block is the one with a viewpoint nearest to where the last sweep ended.
/// Roof rectangles follow, each a lawnmower, nearest first.
pub fn order_structure_viewpoints(
    blocks: &[Building],
    surfaces: &[Surface],
    spec: &InspectionSpec,
    start: Position,
) -> Result<Vec<Viewpoint>, InspectionError> {
    validate(blocks, surfaces, spec)?;
    let surfaces = unique(surfaces);
    check_budget(blocks, &surfaces, spec)?;
    let mut sides: Vec<Vec<Vec<Vec<Viewpoint>>>> = Vec::new();
    let mut roofs: Vec<Vec<Vec<Viewpoint>>> = Vec::new();
    for block in 0..blocks.len() {
        let mut per_side = Vec::new();
        for face in Face::SIDES {
            let surface = Surface { block, face };
            if surfaces.contains(&surface) {
                let columns = surface_viewpoints(blocks, surface, spec)?;
                if !columns.is_empty() {
                    per_side.push(columns);
                }
            }
        }
        if !per_side.is_empty() {
            sides.push(per_side);
        }
        let roof = Surface {
            block,
            face: Face::Roof,
        };
        if surfaces.contains(&roof) {
            // Each uncovered rectangle of a roof is flown as its own lawnmower.
            let plane = face_plane(blocks[block], Face::Roof);
            for region in exposed_regions(&plane, &covers(blocks, block, &plane)) {
                roofs.push(region_viewpoints(&plane, Face::Roof, block, region, spec)?);
            }
        }
    }
    let mut order = Vec::new();
    let mut current = start.components();
    let closest = |groups: &[Vec<Vec<Viewpoint>>], current: [f64; 3]| {
        groups
            .iter()
            .enumerate()
            .filter_map(|(i, columns)| Some((i, nearest(columns, current)?)))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(i, _)| i)
    };
    while !sides.is_empty() {
        let next = sides
            .iter()
            .enumerate()
            .filter_map(|(i, per_side)| {
                let d = per_side
                    .iter()
                    .filter_map(|columns| nearest(columns, current))
                    .min_by(f64::total_cmp)?;
                Some((i, d))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map_or(0, |(i, _)| i);
        sweep_sides(sides.swap_remove(next), &mut current, &mut order);
    }
    while let Some(next) = closest(&roofs, current) {
        sweep_roof(roofs.swap_remove(next), &mut current, &mut order);
    }
    if order.len() > MAX_VIEWPOINTS {
        return Err(InspectionError::Budget(
            "too many viewpoints; increase the stand-off or reduce the overlap",
        ));
    }
    Ok(order)
}

/// Counts, for a grid of cells on each selected surface, how many captures see
/// the cell centre. Cells inside the structure are marked hidden and skipped;
/// surfaces with no outside left are left out.
pub fn evaluate_structure_coverage(
    world: &World,
    blocks: &[Building],
    surfaces: &[Surface],
    spec: &InspectionSpec,
    captures: &[Capture],
) -> Result<Vec<SurfaceCoverage>, InspectionError> {
    let mut result = Vec::new();
    for surface in unique(surfaces) {
        let plane = face_plane(blocks[surface.block], surface.face);
        let covers = covers(blocks, surface.block, &plane);
        if exposed_regions(&plane, &covers).is_empty() {
            continue;
        }
        let columns = (plane.width.ceil() as usize).clamp(1, MAX_COVERAGE_CELLS);
        let rows = (plane.height.ceil() as usize).clamp(1, MAX_COVERAGE_CELLS);
        let cell_width = plane.width / columns as f64;
        let cell_height = plane.height / rows as f64;
        let mut views = vec![0_u16; columns * rows];
        let mut hidden = vec![false; columns * rows];
        for row in 0..rows {
            for column in 0..columns {
                let (s, t) = (
                    (column as f64 + 0.5) * cell_width,
                    (row as f64 + 0.5) * cell_height,
                );
                let index = row * columns + column;
                if covered(&covers, s, t) {
                    hidden[index] = true;
                    continue;
                }
                let point = plane.point(s, t, 0.0);
                for capture in captures {
                    if sees(world, spec, &capture.viewpoint, point, plane.normal)? {
                        views[index] = views[index].saturating_add(1);
                    }
                }
            }
        }
        let [x, y, z] = plane.origin;
        result.push(SurfaceCoverage {
            block: surface.block,
            coverage: FaceCoverage {
                face: surface.face,
                origin: Position::new(x, y, z)?,
                u: plane.u,
                v: plane.v,
                cell_width,
                cell_height,
                columns,
                rows,
                views,
            },
            hidden,
        });
    }
    Ok(result)
}

/// Plans a stop-and-shoot inspection of the selected surfaces of a structure.
///
/// The world must contain every block as a building. The sweeps of the blocks
/// are joined into one flight from `start` to `goal`, as in
/// [`plan_inspection`](super::plan_inspection).
#[allow(clippy::too_many_arguments)]
pub fn plan_structure_inspection(
    world: &World,
    blocks: &[Building],
    surfaces: &[Surface],
    start: Position,
    goal: Position,
    spec: &InspectionSpec,
    limits: PoseLimits,
    options: RouteOptions,
) -> Result<StructureInspection, InspectionError> {
    validate(blocks, surfaces, spec)?;
    check_endpoints(world, start, goal, spec)?;
    let ordered = order_structure_viewpoints(blocks, surfaces, spec, start)?;
    let flight = fly(world, ordered, start, goal, spec, limits, options)?;
    let coverage = evaluate_structure_coverage(world, blocks, surfaces, spec, &flight.captures)?;
    Ok(StructureInspection {
        trajectory: flight.trajectory,
        waypoints: flight.waypoints,
        captures: flight.captures,
        skipped: flight.skipped,
        coverage,
        distance: flight.distance,
    })
}

#[cfg(test)]
mod tests;
