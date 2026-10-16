/**
 * Exports of a reconstructed building: the surfaces as JSON and the mesh as a
 * binary glTF (GLB), both in the model's local east-north-up frame in metres.
 * The frame origin is the marked ground point (WGS84 latitude, longitude and
 * ellipsoid height), so the files can be placed back on the map exactly.
 */
import { drawnParts, levels } from './building';
import type { BuildingModel, Surface } from './building';
import type { Vec3 } from './types';

export const EXPORT_FORMAT = 'drone-traj.building-surfaces';
export const EXPORT_VERSION = 1;

const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const roundVec = (v: Vec3, digits = 3) => v.map((x) => round(x, digits)) as Vec3;

/** The model's local frame, as the exports describe it. */
export function frame(model: BuildingModel) {
  return {
    type: 'ENU',
    units: 'm',
    axes: 'x east, y north, z up',
    origin: {
      latitude: model.origin.latitude,
      longitude: model.origin.longitude,
      height: model.origin.height,
      height_reference: 'WGS84 ellipsoid',
    },
    ground_offset: model.groundOffset,
  };
}

/** The surfaces, parts and frame as one JSON document. `selected` marks chosen surfaces. */
export function surfacesJson(
  model: BuildingModel,
  surfaces: Surface[],
  selected: string[] = [],
): object {
  const chosen = new Set(selected);
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    frame: frame(model),
    attribution: model.attribution,
    building: { id: model.id, name: model.name, parts_complete: model.partsComplete },
    parts: model.parts.map((part) => {
      const { base, eave, top } = levels(part);
      return {
        id: part.id,
        name: part.name,
        kind: part.kind,
        drawn: !part.hidden,
        hidden: part.hidden,
        footprint: part.footprint.map(([x, y]) => [round(x), round(y)]),
        holes: part.holes.map((hole) => hole.map(([x, y]) => [round(x), round(y)])),
        base: round(base + model.groundOffset),
        eave: round(eave + model.groundOffset),
        top: round(top + model.groundOffset),
        roof: {
          shape: part.roof,
          mapped: part.mapped,
          height: round(top - eave),
          direction: part.direction,
          note: part.note,
        },
        sources: part.sources,
        offsets: part.offsets,
      };
    }),
    surfaces: surfaces.map((surface) => ({
      id: surface.id,
      parts: surface.parts,
      kind: surface.kind,
      selected: chosen.has(surface.id),
      planar: surface.planar,
      area: round(surface.area, 2),
      center: roundVec(surface.center),
      normal: roundVec(surface.normal, 5),
      vertices: surface.vertices.map((v) => roundVec(v)),
      triangles: surface.triangles,
      outline: surface.outline,
    })),
  };
}

const MATERIALS: Record<Surface['kind'], [number, number, number, number]> = {
  wall: [0.85, 0.85, 0.82, 1],
  roof: [0.72, 0.36, 0.26, 1],
  floor: [0.5, 0.5, 0.5, 1],
};
const KINDS = Object.keys(MATERIALS) as Surface['kind'][];

/** glTF is y-up: east stays x, up becomes y and north becomes -z. */
const toGltf = ([e, n, u]: Vec3): Vec3 => [e, u, -n];

/**
 * The building as a GLB: one node and one mesh, named after the building, with
 * one primitive per surface whose `extras` hold the surface id, its parts,
 * kind, area and normal. The frame is in the scene's `extras`.
 */
export function surfacesGlb(model: BuildingModel, surfaces: Surface[]): Uint8Array {
  const name = model.name ?? model.id;
  return glb({
    copyright: model.attribution,
    scene: {
      name,
      extras: {
        format: EXPORT_FORMAT,
        frame: { ...frame(model), axes: GLTF_AXES },
        building: model.id,
        parts: drawnParts(model).map((part) => part.id),
      },
    },
    meshes: [{ name, surfaces }],
  });
}

export const GLTF_AXES = 'glTF y-up: x east, y up, z south';

/** One mesh of a GLB: a primitive per surface, with optional extras for the node. */
export interface GlbMesh {
  name: string;
  surfaces: Surface[];
  extras?: object;
}

/**
 * A binary glTF with one node and one mesh per entry of `meshes`. Each surface
 * is a primitive whose `extras` hold its id, parts, kind, area and normal.
 */
export function glb(options: {
  copyright: string;
  scene: { name: string; extras: object };
  meshes: GlbMesh[];
}): Uint8Array {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  const view = (bytes: Uint8Array, target: number) => {
    chunks.push(bytes);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target });
    offset += bytes.byteLength;
    return bufferViews.length - 1;
  };
  const primitive = (surface: Surface) => {
    const points = surface.vertices.map((v) => toGltf(v));
    const positions = new Float32Array(points.flat());
    const normal = toGltf(surface.normal);
    const normals = new Float32Array(surface.vertices.flatMap(() => normal));
    const indices = new Uint32Array(surface.triangles.flat());
    const min = [0, 1, 2].map((i) => Math.min(...points.map((p) => p[i])));
    const max = [0, 1, 2].map((i) => Math.max(...points.map((p) => p[i])));
    accessors.push({
      bufferView: view(new Uint8Array(positions.buffer), 34962),
      componentType: 5126,
      count: surface.vertices.length,
      type: 'VEC3',
      min,
      max,
    });
    accessors.push({
      bufferView: view(new Uint8Array(normals.buffer), 34962),
      componentType: 5126,
      count: surface.vertices.length,
      type: 'VEC3',
    });
    accessors.push({
      bufferView: view(new Uint8Array(indices.buffer), 34963),
      componentType: 5125,
      count: indices.length,
      type: 'SCALAR',
    });
    const a = accessors.length - 3;
    return {
      attributes: { POSITION: a, NORMAL: a + 1 },
      indices: a + 2,
      material: KINDS.indexOf(surface.kind),
      extras: {
        surface: surface.id,
        parts: surface.parts,
        kind: surface.kind,
        area: round(surface.area, 2),
        normal: roundVec(surface.normal, 5),
      },
    };
  };
  const meshes = options.meshes.map((mesh) => ({
    name: mesh.name,
    primitives: mesh.surfaces.map(primitive),
  }));
  const json = {
    asset: {
      version: '2.0',
      generator: 'drone-traj building reconstruction',
      copyright: options.copyright,
    },
    scene: 0,
    scenes: [{ ...options.scene, nodes: meshes.map((_, i) => i) }],
    nodes: options.meshes.map((mesh, i) => ({
      name: mesh.name,
      mesh: i,
      ...(mesh.extras ? { extras: mesh.extras } : {}),
    })),
    meshes,
    materials: KINDS.map((kind) => ({
      name: kind,
      pbrMetallicRoughness: {
        baseColorFactor: MATERIALS[kind],
        metallicFactor: 0,
        roughnessFactor: 0.9,
      },
      doubleSided: false,
    })),
    accessors,
    bufferViews,
    buffers: [{ byteLength: offset }],
  };
  const pad = (length: number) => (4 - (length % 4)) % 4;
  let text = JSON.stringify(json);
  text += ' '.repeat(pad(new TextEncoder().encode(text).byteLength));
  const jsonBytes = new TextEncoder().encode(text);
  const binLength = offset + pad(offset);
  const total = 12 + 8 + jsonBytes.byteLength + 8 + binLength;
  const out = new Uint8Array(total);
  const data = new DataView(out.buffer);
  data.setUint32(0, 0x46546c67, true); // glTF
  data.setUint32(4, 2, true);
  data.setUint32(8, total, true);
  data.setUint32(12, jsonBytes.byteLength, true);
  data.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(jsonBytes, 20);
  let at = 20 + jsonBytes.byteLength;
  data.setUint32(at, binLength, true);
  data.setUint32(at + 4, 0x004e4942, true); // BIN
  at += 8;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** A file name from the building's name or id. */
export function exportName(model: BuildingModel, extension: string): string {
  const base = (model.name ?? model.id).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  return `${base || 'building'}.${extension}`;
}
