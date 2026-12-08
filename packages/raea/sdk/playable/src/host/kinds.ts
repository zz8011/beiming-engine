// The 3D kinds a playable's host draws (scene.ts, through sdk/r3f/src/three), apart from the renderer so the export's
// lint reads them without three.js (`beiming-raea playable`, docs/playables.feature PA4).

/** The kinds a playable draws; the export's lint refuses any other */
export const PLAYABLE_KINDS: ReadonlySet<string> = new Set([
  "Canvas3D", "Group", "Mesh",
  "Box", "Sphere", "Plane", "Cylinder", "Cone", "Torus", "Capsule", "Circle", "Ring",
  "MeshStandardMaterial", "MeshPhysicalMaterial", "MeshBasicMaterial",
  "PerspectiveCamera", "OrthographicCamera",
  "AmbientLight", "DirectionalLight", "PointLight", "SpotLight", "HemisphereLight",
  "Fog", "ToneMapping", "Shadows", "AntiAliasing",
]);
