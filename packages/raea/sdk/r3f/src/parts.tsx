// beiming-raea's parts as React elements: each Part (a beiming-raea/3d component's name and its props, what the R3F input makes and
// the source export writes) drawn by that component. One table, so the input, the export and the tests name the same
// components.
import { Fragment, type ReactNode } from "react";
import {
  AmbientOcclusion, AntiAliasing, Bloom, BufferMesh, Compute, DepthOfField, Environment, Fog, FramePass, Gizmo, Grade, Instances, LensDistortion, Look, RichText, ToneMapping,
} from "beiming-raea/3d";
import {
  AmbientLight, DirectionalLight, Group, Mesh, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
  MeshToonMaterial, OrthographicCamera, PerspectiveCamera, PointLight, RectAreaLight, SpotLight, ThreeShaderMaterial,
} from "@beiming-raea/render/three";
import type { Part } from "./input/material";

export type { Part, Props } from "./input/material";

/** every component a Part may name */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const COMPONENTS: Record<string, (p: any) => ReactNode> = {
  AmbientLight, AmbientOcclusion, AntiAliasing, Bloom, BufferMesh, Compute, DepthOfField, DirectionalLight, Environment, Fog, FramePass, Gizmo, Grade, Group, Instances,
  LensDistortion, Look, Mesh, MeshBasicMaterial,
  MeshPhysicalMaterial, MeshStandardMaterial, MeshToonMaterial, OrthographicCamera, PerspectiveCamera, PointLight,
  RectAreaLight, RichText, SpotLight, ThreeShaderMaterial, ToneMapping,
  // a tone mapping and the Grade carrying three's exposure (lights.ts toneParts)
  Fragment: Fragment as unknown as (p: any) => ReactNode,
};

/** parts as elements, keyed by their place */
export function elementsOf(parts: Part[], at = ""): ReactNode[] {
  return parts.map((p, i) => {
    const C = COMPONENTS[p.type];
    if (!C) throw new TypeError(`beiming-raea/r3f: no beiming-raea make component ${p.type}`);
    const key = `${at}${i}`;
    return p.children ? <C key={key} {...p.props}>{elementsOf(p.children, `${key}.`)}</C> : <C key={key} {...p.props} />;
  });
}
